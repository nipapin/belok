import 'dotenv/config';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFileSync,readdirSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { Pool } from 'pg';

// Explicit opt-in; use only a dedicated test schema. All aQsi traffic is mocked.
test('durable aQsi queue, parallel workers, receipts and uncertain submissions',{skip:!process.env.AQSI_TEST_DATABASE_URL},async()=>{
  const schema=`aqsi_test_${randomUUID().replaceAll('-','')}`;
  const admin=new Pool({connectionString:process.env.AQSI_TEST_DATABASE_URL,ssl:process.env.DATABASE_SSL==='true'?{rejectUnauthorized:false}:undefined});
  const originalFetch=globalThis.fetch;
  let db:typeof import('../src/lib/db')|undefined;
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    const url=new URL(process.env.AQSI_TEST_DATABASE_URL!);
    url.searchParams.set('options',`-c search_path=${schema}`);
    process.env.DATABASE_URL=url.toString();process.env.AQSI_API_KEY='test-only';process.env.AQSI_DEVICE_ID='784146';
    db=await import('../src/lib/db');
    // PostgreSQL advisory locks are shared across schemas. Give test locks a
    // separate namespace so a live worker cannot skip a mocked test tick.
    const lockNamespace=1+parseInt(schema.slice(-7),16);
    db.pool.on('connect',client=>{
      const originalQuery=client.query;
      client.query=((text:unknown,...args:unknown[])=>Reflect.apply(originalQuery,client,[
        typeof text==='string' ? text.replaceAll('(784146,',`(${lockNamespace},`) : text,...args,
      ])) as typeof client.query;
    });
    // zz_inventory_* are optional dev migrations with a separate application order.
    for(const name of readdirSync('migrations').filter(n=>/^\d.*\.sql$/.test(n)).sort()) await db.query(readFileSync(`migrations/${name}`,'utf8').replaceAll("'public'",`'${schema}'`).replaceAll('public.',`"${schema}".`));
    await db.query(`INSERT INTO app_settings (key,value) VALUES ('aqsi',$1),('notification_settings',$2) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,[
      JSON.stringify({enabled:true,deviceId:784146,receiptsEnabled:true,catalogEnabled:false,taxSystemCode:1,taxRateId:6,calculationTypeId:4,calculationSubjectId:1,cashierName:''}),JSON.stringify({adminNewOrdersPush:false,autoPushLoyalty:false})]);
    await db.query(`INSERT INTO categories (id,name) VALUES ('cat','Меню'); INSERT INTO products (id,name,price,"categoryId") VALUES ('p','Новое имя',10,'cat')`);
    const {enqueueCard,processAqsiJobs,cancelAqsiCard,retryAqsiReceipt,reconcileAqsiCardNoCharge,releaseUncertainKioskCard,aqsiOrderState}=await import('../src/lib/aqsiJobs');
    const {applyTbankPaymentStatus}=await import('../src/lib/tbankPayments');
    const {processAqsiCatalog}=await import('../src/lib/aqsiCatalog');
    let ticket=0;
    async function order(id:string,method='CARD') {
      await db!.query(`INSERT INTO orders (id,total,source,"paymentMethod","dailyNumber") VALUES ($1,10,'KIOSK',$2,$3)`,[id,method,++ticket]);
      await db!.query(`INSERT INTO order_items (id,"orderId","productId",quantity,"unitPrice","fiscalName") VALUES ($1,$2,'p',1,10,'Сохранённое имя')`,[randomUUID(),id]);
      if(method==='CARD') await db!.withTransaction(client=>enqueueCard(client,id,10,784146));
    }
    let posts=0;let cancelPosts=0;let fail=false;let loseStatus=false;const operations=new Map<string,{type:string;status:string;result:string|null;message?:string;problems?:string;isCancellationRequested?:boolean}>();
    const payloads:Record<string,unknown>[]=[];
    globalThis.fetch=async(input,init)=>{
      const path=new URL(String(input)).pathname;
      if(init?.method==='POST') {
        if(path.endsWith('/cancel')) {cancelPosts++;return Response.json({operationId:path.split('/').at(-2)});}
        posts++;if(fail)throw new Error('lost response');
        const payload=JSON.parse(String(init.body));payloads.push(payload);
        const id=randomUUID();const card=path.includes('purchase');
        operations.set(id,{type:card?'acquiring.purchase':'receipt.process',status:'Pending',result:null});
        return Response.json({operationId:id});
      }
      if(loseStatus) throw new Error('lost GET connection');
      const op=operations.get(path.split('/').pop()!);assert.ok(op);
      return Response.json({operationId:path.split('/').pop(),deviceId:784146,...op});
    };
    await order('paid-card');
    await Promise.all([processAqsiJobs(),processAqsiJobs()]);assert.equal(posts,1);
    const first=await db.queryOne<{operationId:string}>(`SELECT "operationId" FROM aqsi_jobs WHERE "orderId"='paid-card'`);assert.ok(first);
    operations.set(first.operationId,{type:'acquiring.purchase',status:'Completed',result:JSON.stringify({id:'slip',content:{type:'purchase',amount:1000,responseCode:'000'}})});
    await processAqsiJobs();assert.equal(posts,2);
    assert.equal((await db.queryOne<{paymentStatus:string}>(`SELECT "paymentStatus" FROM orders WHERE id='paid-card'`))?.paymentStatus,'SUCCEEDED');
    assert.equal((payloads[1].positions as {info:{name:string}}[])[0].info.name,'Сохранённое имя');
    const receiptInfo=payloads[1].info as {additionalAttribute:string;additionalUserAttribute:{name:string;value:string}};
    assert.equal(Buffer.byteLength(receiptInfo.additionalAttribute,'utf8'),16);
    assert.equal(receiptInfo.additionalUserAttribute.value,'#1');
    const receipt=await db.queryOne<{operationId:string;submittedAt:Date}>(`SELECT "operationId","submittedAt" FROM aqsi_jobs WHERE "orderId"='paid-card' AND kind='RECEIPT'`);assert.ok(receipt);
    assert.ok(receipt.submittedAt instanceof Date,'record actual submission attempt time');
    operations.set(receipt.operationId,{type:'receipt.process',status:'Completed',result:JSON.stringify({id:'receipt',isNonFiscal:false,info:{typeId:1,sum:1000,additionalAttribute:(payloads[1].info as {additionalAttribute:string}).additionalAttribute}})});
    await processAqsiJobs();await processAqsiJobs();assert.equal(posts,2);
    await order('sbp','SBP');
    await Promise.all([applyTbankPaymentStatus('sbp','CONFIRMED'),applyTbankPaymentStatus('sbp','CONFIRMED')]);
    assert.equal((await db.query<{id:string}>(`SELECT id FROM aqsi_jobs WHERE "orderId"='sbp' AND kind='RECEIPT'`)).length,1);
    await processAqsiJobs();const sbpReceipt=await db.queryOne<{id:string;operationId:string}>(`SELECT id,"operationId" FROM aqsi_jobs WHERE "orderId"='sbp'`);assert.ok(sbpReceipt);
    operations.set(sbpReceipt.operationId,{type:'receipt.process',status:'Error',result:null,problems:'Unexpected',message:'Указана недопустимая СНО'});
    await processAqsiJobs();
    assert.match((await db.queryOne<{error:string}>('SELECT error FROM aqsi_jobs WHERE id=$1',[sbpReceipt.id]))!.error,/Указана недопустимая СНО/);
    await db.query(`UPDATE app_settings SET value=jsonb_set(value,'{taxSystemCode}','2') WHERE key='aqsi'`);
    assert.equal(await retryAqsiReceipt(sbpReceipt.id),true);
    assert.equal((await db.queryOne<{submittedAt:Date|null}>(`SELECT "submittedAt" FROM aqsi_jobs WHERE id=$1`,[sbpReceipt.id]))?.submittedAt,null);
    const retryBefore=posts;
    await processAqsiJobs();await processAqsiJobs();assert.equal(posts,retryBefore+1);
    assert.equal((payloads.at(-1)!.info as {taxSystemCode:number}).taxSystemCode,2,'retry must rebuild using corrected fiscal settings');
    assert.equal(await retryAqsiReceipt(sbpReceipt.id),false,'processing receipt must never be submitted again');
    const retried=await db.queryOne<{operationId:string}>(`SELECT "operationId" FROM aqsi_jobs WHERE id=$1`,[sbpReceipt.id]);assert.ok(retried);
    assert.notEqual(retried.operationId,sbpReceipt.operationId);
    operations.set(retried.operationId,{type:'receipt.process',status:'Completed',result:JSON.stringify({id:'sbp-receipt',isNonFiscal:false,info:{typeId:1,sum:1000,additionalAttribute:(payloads.at(-1)!.info as {additionalAttribute:string}).additionalAttribute}})});await processAqsiJobs();
    assert.equal(await retryAqsiReceipt(sbpReceipt.id),false,'successful receipt must never be submitted again');
    await order('cancel-race');await processAqsiJobs();await cancelAqsiCard('cancel-race');
    await cancelAqsiCard('cancel-race');
    assert.equal(cancelPosts,1,'repeated cancel action must never resend a financial POST');
    assert.equal((await db.queryOne<{paymentStatus:string}>(`SELECT "paymentStatus" FROM orders WHERE id='cancel-race'`))?.paymentStatus,'PENDING','requesting cancellation is not confirmation');
    const racing=await db.queryOne<{operationId:string}>(`SELECT "operationId" FROM aqsi_jobs WHERE "orderId"='cancel-race'`);assert.ok(racing);
    operations.set(racing.operationId,{type:'acquiring.purchase',status:'Completed',result:JSON.stringify({id:'racing-slip',content:{type:'purchase',amount:1000,responseCode:'000'}})});await processAqsiJobs();
    assert.equal((await db.queryOne<{paymentStatus:string}>(`SELECT "paymentStatus" FROM orders WHERE id='cancel-race'`))?.paymentStatus,'SUCCEEDED');
    const racingReceipt=await db.queryOne<{operationId:string}>(`SELECT "operationId" FROM aqsi_jobs WHERE "orderId"='cancel-race' AND kind='RECEIPT'`);assert.ok(racingReceipt);
    const racingPayload=payloads.at(-1)!;
    operations.set(racingReceipt.operationId,{type:'receipt.process',status:'Completed',result:JSON.stringify({id:'racing-receipt',isNonFiscal:false,info:{typeId:1,sum:1000,additionalAttribute:(racingPayload.info as {additionalAttribute:string}).additionalAttribute}})});await processAqsiJobs();
    await order('cancel-connection-loss');await processAqsiJobs();
    const disconnected=await db.queryOne<{operationId:string}>(`SELECT "operationId" FROM aqsi_jobs WHERE "orderId"='cancel-connection-loss'`);assert.ok(disconnected);
    await cancelAqsiCard('cancel-connection-loss');
    loseStatus=true;await processAqsiJobs();loseStatus=false;
    assert.equal((await db.queryOne<{paymentStatus:string}>(`SELECT "paymentStatus" FROM orders WHERE id='cancel-connection-loss'`))?.paymentStatus,'PENDING');
    assert.equal((await db.queryOne<{state:string}>(`SELECT state FROM aqsi_jobs WHERE "orderId"='cancel-connection-loss'`))?.state,'PROCESSING');
    const unresolved=await db.queryOne<{id:string}>(`SELECT id FROM aqsi_jobs WHERE "orderId"='cancel-connection-loss'`);assert.ok(unresolved);
    await assert.rejects(()=>reconcileAqsiCardNoCharge(unresolved.id,'test-admin','Still pending on terminal; cannot claim no debit',false),
      /aQsi не подтвердил окончание/);
    operations.set(disconnected.operationId,{type:'acquiring.purchase',status:'Canceled',result:null,isCancellationRequested:true});
    await processAqsiJobs();
    assert.equal((await db.queryOne<{paymentStatus:string}>(`SELECT "paymentStatus" FROM orders WHERE id='cancel-connection-loss'`))?.paymentStatus,'CANCELLED');
    await order('uncertain');fail=true;const before=posts;
    await processAqsiJobs();await processAqsiJobs();assert.equal(posts,before+1);
    assert.equal((await db.queryOne<{state:string}>(`SELECT state FROM aqsi_jobs WHERE "orderId"='uncertain'`))?.state,'UNKNOWN');
    assert.equal((await db.queryOne<{paymentStatus:string}>(`SELECT "paymentStatus" FROM orders WHERE id='uncertain'`))?.paymentStatus,'PENDING');
    assert.equal((await db.query(`SELECT id FROM aqsi_cash_orders WHERE "orderId"='uncertain'`)).length,0,'uncertain payment cannot become a payable deferred order');
    await order('next-card');await processAqsiJobs();assert.equal(posts,before+1,'unknown result must block next terminal payment');
    const unknownJob=await db.queryOne<{id:string}>(`SELECT id FROM aqsi_jobs WHERE "orderId"='uncertain'`);assert.ok(unknownJob);
    await releaseUncertainKioskCard(unknownJob.id,'test-admin','No response; kiosk screen needed for cash customers');
    await releaseUncertainKioskCard(unknownJob.id,'test-admin','Repeated client request must stay idempotent');
    assert.equal((await aqsiOrderState('uncertain')).kioskReleased,true,'screen can be released without a false bank cancellation');
    assert.equal((await db.queryOne<{paymentStatus:string}>(`SELECT "paymentStatus" FROM orders WHERE id='uncertain'`))?.paymentStatus,'PENDING','UI release does not cancel bank payment');
    assert.equal((await db.query<{id:string}>(`SELECT "jobId" FROM aqsi_kiosk_releases WHERE "orderId"='uncertain'`)).length,1,'release is audited once');
    const existingOrders=(await db.query<{id:string}>(`SELECT id FROM orders`)).length;
    await reconcileAqsiCardNoCharge(unknownJob.id,'test-admin','aQsi history checked: no card transaction; cash paid at register',true);
    assert.equal((await db.queryOne<{paymentStatus:string;status:string}>(`SELECT "paymentStatus",status FROM orders WHERE id='uncertain'`))?.paymentStatus,'CANCELLED');
    assert.equal((await db.queryOne<{status:string}>(`SELECT status FROM orders WHERE id='uncertain'`))?.status,'CANCELLED');
    assert.equal((await db.query<{id:string}>(`SELECT id FROM orders`)).length,existingOrders,'cash settlement elsewhere does not create a duplicate sale');
    assert.equal((await db.query<{id:string}>(`SELECT id FROM aqsi_cash_orders WHERE "orderId"='uncertain'`)).length,0);
    assert.equal((await db.queryOne<{cashPaidElsewhere:boolean}>(`SELECT "cashPaidElsewhere" FROM aqsi_card_reconciliations WHERE "orderId"='uncertain'`))?.cashPaidElsewhere,true);
    await assert.rejects(()=>reconcileAqsiCardNoCharge(unknownJob.id,'test-admin','second closure should not succeed',true));
    fail=false;
    await processAqsiJobs();assert.equal(posts,before+2);
    const next=await db.queryOne<{operationId:string}>(`SELECT "operationId" FROM aqsi_jobs WHERE "orderId"='next-card'`);assert.ok(next);
    await db.query(`INSERT INTO users (id,email,"passwordHash","bonusBalance") VALUES ('fallback-user','fallback@example.test','unused-test-hash',10)`);
    await db.query(`UPDATE orders SET "userId"='fallback-user',"bonusUsed"=3 WHERE id='next-card'`);
    await cancelAqsiCard('next-card','DEFER');
    operations.set(next.operationId,{type:'acquiring.purchase',status:'Canceled',result:null});await processAqsiJobs();
    await processAqsiJobs();
    assert.equal((await db.queryOne<{paymentStatus:string}>(`SELECT "paymentStatus" FROM orders WHERE id='next-card'`))?.paymentStatus,'PENDING');
    assert.equal((await db.queryOne<{status:string}>(`SELECT status FROM orders WHERE id='next-card'`))?.status,'PENDING');
    assert.equal((await db.queryOne<{bonusBalance:number}>(`SELECT "bonusBalance" FROM users WHERE id='fallback-user'`))?.bonusBalance,10,'fallback must not refund spent bonuses');
    assert.equal((await db.query(`SELECT id FROM aqsi_cash_orders WHERE "orderId"='next-card'`)).length,1,'failure enqueues the same order exactly once');
    assert.equal((await db.queryOne<{state:string}>(`SELECT state FROM aqsi_jobs WHERE "orderId"='next-card' AND kind='CARD'`))?.state,'FAILED');
    assert.equal(posts,before+2,'fallback never retries the acquiring purchase');
    await order('defer-wins');await processAqsiJobs();
    const deferWins=await db.queryOne<{operationId:string}>(`SELECT "operationId" FROM aqsi_jobs WHERE "orderId"='defer-wins' AND kind='CARD'`);assert.ok(deferWins);
    await cancelAqsiCard('defer-wins','DEFER');
    assert.equal((await db.query(`SELECT id FROM aqsi_cash_orders WHERE "orderId"='defer-wins'`)).length,0,'cancel request alone cannot enable another payment');
    operations.set(deferWins.operationId,{type:'acquiring.purchase',status:'Completed',result:JSON.stringify({id:'defer-wins-slip',content:{type:'purchase',amount:1000,responseCode:'000'}})});
    await processAqsiJobs();
    assert.equal((await db.queryOne<{paymentStatus:string}>(`SELECT "paymentStatus" FROM orders WHERE id='defer-wins'`))?.paymentStatus,'SUCCEEDED','a successful payment wins over a transfer request');
    assert.equal((await db.query(`SELECT id FROM aqsi_cash_orders WHERE "orderId"='defer-wins'`)).length,0);
    const deferReceipt=await db.queryOne<{operationId:string;payload:Record<string,unknown>}>(`SELECT "operationId",payload FROM aqsi_jobs WHERE "orderId"='defer-wins' AND kind='RECEIPT'`);assert.ok(deferReceipt);
    operations.set(deferReceipt.operationId,{type:'receipt.process',status:'Completed',result:JSON.stringify({id:'defer-wins-receipt',isNonFiscal:false,info:{typeId:1,sum:1000,additionalAttribute:(deferReceipt.payload.info as {additionalAttribute:string}).additionalAttribute}})});
    await processAqsiJobs();
    await order('defer-confirmed');await processAqsiJobs();
    const deferConfirmed=await db.queryOne<{operationId:string}>(`SELECT "operationId" FROM aqsi_jobs WHERE "orderId"='defer-confirmed' AND kind='CARD'`);assert.ok(deferConfirmed);
    await cancelAqsiCard('defer-confirmed','DEFER');
    await processAqsiJobs();
    assert.equal((await db.query(`SELECT id FROM aqsi_cash_orders WHERE "orderId"='defer-confirmed'`)).length,0,'pending remote cancellation must keep the fallback blocked');
    operations.set(deferConfirmed.operationId,{type:'acquiring.purchase',status:'Canceled',result:null,isCancellationRequested:true});
    await processAqsiJobs();
    assert.equal((await db.query(`SELECT id FROM aqsi_cash_orders WHERE "orderId"='defer-confirmed'`)).length,1);
    await order('cancel-unsent');await cancelAqsiCard('cancel-unsent');
    assert.equal((await db.queryOne<{paymentStatus:string}>(`SELECT "paymentStatus" FROM orders WHERE id='cancel-unsent'`))?.paymentStatus,'CANCELLED');
    assert.equal((await db.query(`SELECT id FROM aqsi_cash_orders WHERE "orderId"='cancel-unsent'`)).length,0,'abandoning an order does not create a payable fallback');
    await order('cancel-timeout');await processAqsiJobs();
    const cancelledTimeout=await db.queryOne<{operationId:string}>(`SELECT "operationId" FROM aqsi_jobs WHERE "orderId"='cancel-timeout' AND kind='CARD'`);assert.ok(cancelledTimeout);
    await cancelAqsiCard('cancel-timeout');
    operations.set(cancelledTimeout.operationId,{type:'acquiring.purchase',status:'Timeout',result:null,isCancellationRequested:true});await processAqsiJobs();
    assert.equal((await db.queryOne<{paymentStatus:string}>(`SELECT "paymentStatus" FROM orders WHERE id='cancel-timeout'`))?.paymentStatus,'PENDING','remote timeout is not proof of no card debit');
    assert.equal((await db.queryOne<{state:string}>(`SELECT state FROM aqsi_jobs WHERE "orderId"='cancel-timeout'`))?.state,'UNKNOWN');
    const timeoutJob=await db.queryOne<{id:string}>(`SELECT id FROM aqsi_jobs WHERE "orderId"='cancel-timeout'`);assert.ok(timeoutJob);
    await reconcileAqsiCardNoCharge(timeoutJob.id,'test-admin','Checked terminal closure and aQsi history: no debit',false);
    assert.equal((await db.queryOne<{paymentStatus:string}>(`SELECT "paymentStatus" FROM orders WHERE id='cancel-timeout'`))?.paymentStatus,'CANCELLED');
    assert.equal((await db.query(`SELECT id FROM aqsi_cash_orders WHERE "orderId"='cancel-timeout'`)).length,0);
    await order('error-with-result');await processAqsiJobs();
    const errorResult=await db.queryOne<{operationId:string}>(`SELECT "operationId" FROM aqsi_jobs WHERE "orderId"='error-with-result' AND kind='CARD'`);assert.ok(errorResult);
    operations.set(errorResult.operationId,{type:'acquiring.purchase',status:'Error',result:'{}'});await processAqsiJobs();
    assert.equal((await db.query(`SELECT id FROM aqsi_cash_orders WHERE "orderId"='error-with-result'`)).length,0,'an ambiguous result cannot be paid again');
    // This test-only terminal is now clear; preserve the UNKNOWN assertion above.
    await db.query(`UPDATE aqsi_jobs SET state='FAILED' WHERE "orderId"='error-with-result'`);
    await db.query(`UPDATE orders SET "paymentStatus"='CANCELLED' WHERE id='error-with-result'`);
    const cardPosts=posts;
    const {enqueueCashOrder,processAqsiCashOrders,cashOrderCancellationBlocked}=await import('../src/lib/aqsiCashOrders');
    const {receiptOrderReference}=await import('../src/lib/aqsiReceipt');
    const cashRemote=new Map<string,Record<string,unknown>>();
    const cashPayloads:Record<string,unknown>[]=[];
    let loseCashResponse=false;
    globalThis.fetch=async(input,init)=>{
      const path=new URL(String(input)).pathname;
      assert.ok(path.includes('/v2/Orders/simple'),'cash flow must never call acquiring or receipt creation');
      if(init?.method==='POST') {
        const payload=JSON.parse(String(init.body));cashPayloads.push(payload);
        const id=randomUUID();cashRemote.set(payload.id,{device:784146,status:'Отложен',content:payload.content,receipts:[],uid:id});
        if(loseCashResponse) throw new Error('cash response lost after creating order');
        return Response.json({guid:id});
      }
      const remote=cashRemote.get(decodeURIComponent(path.split('/').pop()!));
      assert.ok(remote);return Response.json(remote);
    };
    await Promise.all([processAqsiCashOrders(),processAqsiCashOrders()]);
    const fallbackPayload=cashPayloads.find(p=>p.id==='belok:next-card');assert.ok(fallbackPayload);
    assert.match(String(fallbackPayload.description),/оплата на кассе/);
    assert.equal(fallbackPayload.number,String((await db.queryOne<{dailyNumber:number}>(`SELECT "dailyNumber" FROM orders WHERE id='next-card'`))?.dailyNumber));
    const fallbackRemote=cashRemote.get('belok:next-card')!;
    fallbackRemote.status='Оплачен';fallbackRemote.receipts=[{id:randomUUID(),isNonFiscal:false,amount:10,fp:'12345',documentNumber:4,content:{type:1,additionalAttribute:receiptOrderReference('next-card')}}];
    await db.query(`UPDATE aqsi_cash_orders SET "checkedAt"=NULL`);await processAqsiCashOrders();
    assert.equal((await db.queryOne<{paymentStatus:string}>(`SELECT "paymentStatus" FROM orders WHERE id='next-card'`))?.paymentStatus,'SUCCEEDED');
    assert.equal((await db.query(`SELECT id FROM aqsi_jobs WHERE "orderId"='next-card' AND kind='RECEIPT'`)).length,0,'cashier already created the fallback receipt');
    const cashBaseline=cashPayloads.length;
    async function cashOrder(id:string) {
      await order(id,'CASH');
      await db!.withTransaction(async client=>{await enqueueCashOrder(client,id,784146);await enqueueCashOrder(client,id,784146)});
    }
    await cashOrder('cash-paid');
    await Promise.all([processAqsiCashOrders(),processAqsiCashOrders()]);
    assert.equal(cashPayloads.length,cashBaseline+1,'parallel workers and duplicate enqueue create only one deferred order');
    const cashContent=cashPayloads.find(p=>p.id==='belok:cash-paid')!.content as {checkClose:{taxationSystem:number;payments?:unknown};positions:{price:number;quantity:number;id?:string}[]};
    assert.equal(cashContent.checkClose.taxationSystem,1,'USN revenue uses 1 in Orders V2, 2 in Receipts V4');
    assert.equal(cashContent.checkClose.payments,undefined,'cash order must not be marked prepaid');
    assert.equal(cashContent.positions[0].price,10,'Orders V2 prices are rubles');
    assert.equal(cashContent.positions[0].id,undefined,'inline positions do not require catalog synchronization');
    assert.equal(await cashOrderCancellationBlocked('cash-paid',true),true,'sent order must be cancelled on terminal first');
    assert.equal((await db.queryOne<{paymentStatus:string}>(`SELECT "paymentStatus" FROM orders WHERE id='cash-paid'`))?.paymentStatus,'PENDING');
    const paidRemote=cashRemote.get('belok:cash-paid')!;
    paidRemote.status='Оплачен';paidRemote.receipts=[{id:randomUUID(),isNonFiscal:false,amount:10,fp:'12345',documentNumber:5,content:{type:1,additionalAttribute:receiptOrderReference('cash-paid')}}];
    await db.query(`UPDATE aqsi_cash_orders SET "checkedAt"=NULL`);
    await processAqsiCashOrders();await processAqsiCashOrders();
    assert.equal((await db.queryOne<{paymentStatus:string}>(`SELECT "paymentStatus" FROM orders WHERE id='cash-paid'`))?.paymentStatus,'SUCCEEDED');
    assert.equal((await db.query(`SELECT id FROM aqsi_jobs WHERE "orderId"='cash-paid'`)).length,0,'cashier receipt must never enqueue duplicate fiscalization');
    await cashOrder('cash-uncertain');loseCashResponse=true;
    await processAqsiCashOrders();
    assert.equal((await db.queryOne<{state:string}>(`SELECT state FROM aqsi_cash_orders WHERE "orderId"='cash-uncertain'`))?.state,'UNKNOWN');
    await processAqsiCashOrders();
    assert.equal((await db.queryOne<{state:string}>(`SELECT state FROM aqsi_cash_orders WHERE "orderId"='cash-uncertain'`))?.state,'WAITING','recover a lost POST response with GET only');
    assert.equal(cashPayloads.length,cashBaseline+2,'lost response must not resubmit');
    cashRemote.get('belok:cash-uncertain')!.status='Отменен';
    await db.query(`UPDATE aqsi_cash_orders SET "checkedAt"=NULL`);await processAqsiCashOrders();
    assert.equal((await db.queryOne<{status:string}>(`SELECT status FROM orders WHERE id='cash-uncertain'`))?.status,'CANCELLED');
    await cashOrder('cash-unsent');assert.equal(await cashOrderCancellationBlocked('cash-unsent',true),false);
    await processAqsiCashOrders();assert.equal(cashPayloads.length,cashBaseline+2,'unsent cancelled order is never delivered');
    loseCashResponse=false;await cashOrder('cash-wrong-receipt');await processAqsiCashOrders();
    const wrongRemote=cashRemote.get('belok:cash-wrong-receipt')!;
    wrongRemote.status='Оплачен';wrongRemote.receipts=[{id:randomUUID(),isNonFiscal:false,amount:11,fp:'12345',documentNumber:6,content:{type:1,additionalAttribute:receiptOrderReference('cash-wrong-receipt')}}];
    await db.query(`UPDATE aqsi_cash_orders SET "checkedAt"=NULL`);await processAqsiCashOrders();
    assert.equal((await db.queryOne<{state:string}>(`SELECT state FROM aqsi_cash_orders WHERE "orderId"='cash-wrong-receipt'`))?.state,'UNKNOWN');
    assert.equal((await db.queryOne<{paymentStatus:string}>(`SELECT "paymentStatus" FROM orders WHERE id='cash-wrong-receipt'`))?.paymentStatus,'PENDING');
    const oldRevision=(await db.queryOne<{revision:string}>('SELECT revision FROM aqsi_catalog_sync'))?.revision;
    await db.query(`UPDATE products SET price=11 WHERE id='p'`);
    assert.notEqual((await db.queryOne<{revision:string}>('SELECT revision FROM aqsi_catalog_sync'))?.revision,oldRevision);
    await processAqsiCatalog(); // Disabled: must never upload catalog.
    assert.equal(posts,cardPosts);
    await order('expired');await db.query(`UPDATE aqsi_jobs SET "createdAt"=NOW()-INTERVAL '3 minutes' WHERE "orderId"='expired'`);await processAqsiJobs();
    assert.equal(posts,cardPosts,'expired queued cards must never be submitted');
    assert.equal((await db.queryOne<{paymentStatus:string}>(`SELECT "paymentStatus" FROM orders WHERE id='expired'`))?.paymentStatus,'CANCELLED');
    assert.equal((await db.query(`SELECT id FROM aqsi_cash_orders WHERE "orderId"='expired'`)).length,0,'an unsent expired card cannot create a second payable till order');
    // Bulk upsert and verification, including disabling a deleted site product.
    await db.query(`UPDATE app_settings SET value=jsonb_set(value,'{catalogEnabled}','true') WHERE key='aqsi'`);
    let categories:Record<string,unknown>[]=[];
    const goods=new Map<string,Record<string,unknown>>();
    let uploads=0;
    globalThis.fetch=async(input,init)=>{
      const path=new URL(String(input)).pathname;
      if(init?.method==='POST') {
        assert.ok(init.body instanceof FormData);
        const file=init.body.get('file');assert.ok(file instanceof Blob);
        const bulk=JSON.parse(gunzipSync(new Uint8Array(await file.arrayBuffer())).toString());
        assert.equal(bulk.removeObsolete,false);
        uploads++;
        if(path.endsWith('ListGoodsCategories')) categories=bulk.payload;
        else for(const good of bulk.payload) goods.set(good.id,good);
        return Response.json({guid:randomUUID()});
      }
      if(path.endsWith('GoodsCategory/list')) return Response.json(categories);
      if(path.endsWith('/status')) return Response.json({status:'success'});
      const good=goods.get(decodeURIComponent(path.split('/').pop()!));assert.ok(good);return Response.json(good);
    };
    await processAqsiCatalog();await processAqsiCatalog();await processAqsiCatalog();await processAqsiCatalog();
    assert.equal(uploads,2);assert.equal(goods.get('belok:p')?.price,11);
    assert.equal((await db.queryOne<{phase:string}>('SELECT phase FROM aqsi_catalog_sync'))?.phase,'IDLE');
    await db.query(`DELETE FROM order_items; DELETE FROM products WHERE id='p'`);
    await processAqsiCatalog();await processAqsiCatalog();await processAqsiCatalog();await processAqsiCatalog();
    assert.equal(goods.get('belok:p')?.nonTradable,true);
    const {requestKioskRefresh,reportKioskClient,listKioskClients,kioskRefreshCommand}=await import('../src/lib/kioskControl');
    const {setAppSetting}=await import('../src/lib/appSettings');
    const firstClient=randomUUID();const secondClient=randomUUID();
    assert.equal(await reportKioskClient({id:firstClient,revision:'1234567',busy:true,lastRefreshId:null}),null);
    const targeted=await requestKioskRefresh(firstClient);
    assert.equal((await kioskRefreshCommand(firstClient))?.id,targeted.id);
    assert.equal(await kioskRefreshCommand(secondClient),null,'a targeted refresh must not reach another kiosk');
    assert.equal((await reportKioskClient({id:firstClient,revision:'1234567',busy:true,lastRefreshId:null}))?.id,targeted.id,'busy/offline kiosk retains its unacknowledged command');
    const all={id:randomUUID(),requestedAt:'2099-01-01T00:00:00.000Z'};
    await setAppSetting('kiosk_refresh',all);
    assert.equal((await kioskRefreshCommand(firstClient))?.id,all.id);
    assert.equal((await kioskRefreshCommand(secondClient))?.id,all.id);
    await reportKioskClient({id:firstClient,revision:'7654321',busy:false,lastRefreshId:all.id});
    const clients=await listKioskClients();assert.equal(clients.length,1);
    assert.equal(clients[0].lastRefreshId,clients[0].command?.id,'admin can verify the acknowledgement and the loaded version');
    assert.equal(clients[0].revision,'7654321');
  } finally {
    globalThis.fetch=originalFetch;
    if(db) await db.pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  }
});
