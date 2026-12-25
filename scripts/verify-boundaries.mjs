import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';
import fs from 'node:fs';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client.ts';

const tenant=n=>'10000000-0000-4000-8000-'+String(n).padStart(12,'0');
const member=n=>'20000000-0000-4000-8000-'+String(n).padStart(12,'0');
const today='2026-12-16';
const one=async(c,sql,params=[])=>(await c.query(sql,params)).rows[0];
async function transaction(pool,business,fn) {
  const c=await pool.connect();
  try{
    await c.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
    if(business)await c.query("SELECT set_config('khata.tenant_id',$1,true)",[business]);
    c.fixturePostings=[];
    const result=await fn(c);
    for(const [tenant,id] of c.fixturePostings)await c.query("UPDATE journals SET status='POSTED' WHERE tenant_id=$1 AND id=$2",[tenant,id]);
    await c.query('COMMIT');
    return result;
  }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
}
async function rejects(fn,codes,label){await assert.rejects(fn,e=>codes.includes(e.code),label);console.log('PASS '+label);}
async function race(fn,label){
  const result=await Promise.allSettled([fn(),fn()]);
  assert.equal(result.filter(r=>r.status==='fulfilled').length,1,label);
  const failure=result.find(r=>r.status==='rejected').reason;
  assert(['40001','23505','23514','40P01'].includes(failure.code),String(failure));
  console.log('PASS '+label+' ('+failure.code+')');
}
export async function verify({appUrl,workerUrl,owner}){
  const app=new pg.Pool({connectionString:appUrl,max:3}), worker=new pg.Pool({connectionString:workerUrl,max:1});
  const prisma=new PrismaClient({adapter:new PrismaPg({connectionString:appUrl,max:1})});
  const A=tenant(1), B=tenant(2), tx=fn=>transaction(app,A,fn);
  try{
    const read=async(business,abort=false)=>prisma.$transaction(async db=>{
      if(business)await db.$executeRaw`SELECT set_config('khata.tenant_id',${business},true)`;
      const rows=await db.party.findMany({select:{tenantId:true}});
      assert(rows.every(r=>r.tenantId===business));assert.equal(rows.length,business?2:0);
      if(abort)throw Error('fixture rollback');
      return (await db.$queryRaw`SELECT pg_backend_pid() AS pid`)[0].pid;
    });
    const pid=await read(A);assert.equal(await read(B),pid);await assert.rejects(()=>read(A,true),/fixture rollback/);assert.equal(await read(null),pid);
    console.log('PASS generated Prisma client, max-one pool, tenant switch, missing scope and rollback reuse');
    const rights=(await owner.query("SELECT table_name,column_name,privilege_type FROM information_schema.column_privileges WHERE table_schema='public' AND table_name IN ('sync_party_changes','sync_heads','sync_installations') AND grantee='kf_application'")).rows;
    const grants={
      sync_installations:{SELECT:'tenant_id id actor_id installation_id client_key binding_hash request_hash created_at expires_at revoked_at',INSERT:'tenant_id actor_id installation_id client_key binding_hash request_hash'},
      sync_heads:{SELECT:'tenant_id revision retained_floor'},
      sync_party_changes:{SELECT:'tenant_id revision kind party_id version removed'}
    };
    const expected=Object.entries(grants).flatMap(([t,actions])=>Object.entries(actions).flatMap(([op,cols])=>cols.split(' ').map(col=>t+'.'+col+':'+op)));
    assert.deepEqual(rights.map(r=>r.table_name+'.'+r.column_name+':'+r.privilege_type).sort(),expected.sort());
    await rejects(()=>tx(c=>c.query("UPDATE sync_heads SET revision=revision+1")),['42501'],'feed writes denied to application');
    const head=async c=>Number((await one(c,"SELECT revision FROM sync_heads WHERE tenant_id=$1",[A]))?.revision??0);
    const watermark=await tx(head);
    await assert.rejects(()=>tx(async c=>{
      await c.query("UPDATE parties SET version=version+1 WHERE tenant_id=$1 AND kind='CUSTOMER'",[A]);
      assert.equal(await head(c),watermark+1);
      assert.equal((await one(c,'SELECT count(*)::int n FROM sync_party_changes WHERE tenant_id=$1 AND revision>$2',[A,watermark])).n,1);
      throw Error('rollback change');
    }),/rollback change/);
    assert.equal(await tx(head),watermark);
    assert.equal(await transaction(app,B,head),0);
    assert.equal(await transaction(app,null,head),0);
    console.log('PASS 25 exact sync grants, tenant isolation, transactional change and rollback');
    const readMaster=(c,t,where)=>one(c,'SELECT id FROM '+t+' WHERE '+where);
    const data=await Promise.all([A,B].map(t=>transaction(app,t,async c=>({
      party:(await readMaster(c,'parties',"kind='CUSTOMER'")).id,
      cash:(await readMaster(c,'accounts',"code='100'")).id,
      ar:(await readMaster(c,'accounts',"code='110'")).id,
      revenue:(await readMaster(c,'accounts',"code='400'")).id,
      method:(await readMaster(c,'payment_methods','true')).id,
      category:(await readMaster(c,'expense_categories','true')).id,
      series:(await readMaster(c,'document_series','true')).id,
      role:(await readMaster(c,'tenant_roles',"name='Staff'")).id
    }))));
    const [a,b]=data;
    const scoped=await tx(async c=>{
      const info=await one(c,'SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user');assert.deepEqual(info,{rolsuper:false,rolbypassrls:false});
      for(const stmt of ['SELECT 1 FROM parties','UPDATE parties SET name=name','DELETE FROM parties'])assert.equal((await c.query(stmt+' WHERE tenant_id=$1',[B])).rowCount,0);
      return (await c.query('EXPLAIN SELECT * FROM journal_lines WHERE tenant_id=$1 AND party_id=$2',[A,a.party])).rows.length;
    });assert(scoped>0);
    await rejects(()=>tx(c=>c.query("INSERT INTO parties(tenant_id,kind,code,name) VALUES($1,'CUSTOMER','X','Foreign')",[B])),['42501'],'foreign tenant insert denied');
    await rejects(()=>tx(c=>c.query('INSERT INTO role_assignments(tenant_id,membership_id,role_id) VALUES($1,$2,$3)',[A,member(1),b.role])),['23503'],'cross-tenant role FK');
    const insertDraft=(c,t,party,actor)=>one(c,'INSERT INTO invoices(tenant_id,party_id,creator_id,book_date,total) VALUES($1,$2,$3,$4,100) RETURNING id',[t,party,actor,today]);
    await rejects(()=>tx(c=>insertDraft(c,A,b.party,member(1))),['23503'],'cross-tenant invoice customer');
    const foreignInvoice=(await transaction(app,B,c=>insertDraft(c,B,b.party,member(2)))).id;
    const line=(c,t,invoice)=>c.query("INSERT INTO invoice_lines(tenant_id,invoice_id,line_no,description,quantity,unit_price,line_total) VALUES($1,$2,1,'Fixture',1,100,100)",[t,invoice]);
    await rejects(()=>tx(c=>line(c,A,foreignInvoice)),['23503'],'cross-tenant invoice detail');
    await transaction(worker,A,async c=>{assert.equal((await c.query('SELECT id FROM tenants WHERE id=$1',[B])).rowCount,0);});
    await transaction(worker,null,async c=>assert.equal((await c.query('SELECT id FROM tenants')).rowCount,0));
    await rejects(()=>transaction(worker,A,c=>c.query('SELECT id FROM journals')),['42501'],'worker lacks ledger access');
    await rejects(()=>tx(c=>c.query('SELECT password_hash FROM users')),['42501'],'business role cannot read credential verifiers');
    await rejects(()=>tx(c=>c.query('ALTER TABLE parties DISABLE ROW LEVEL SECURITY')),['42501'],'application lacks migration privileges');
    async function post(c,lines,{key=randomUUID(),reverse=null,reason=null,complete=true}={}){
      const fp=createHash('sha256').update(key).digest('hex');
      const intent=await one(c,"INSERT INTO operation_intents(tenant_id,actor_id,action,client_key,fingerprint,completed_at) VALUES($1,$2,'post',$3,$4,now()) RETURNING id",[A,member(1),key,fp]);
      const j=await one(c,"INSERT INTO journals(tenant_id,intent_id,book_date,description,reverse_of_id,reason) VALUES($1,$2,$3,'Fixture',$4,$5) RETURNING id",[A,intent.id,today,reverse,reason]);
      for(const [i,[account,side,amount,party]] of lines.entries())await c.query('INSERT INTO journal_lines(tenant_id,journal_id,line_no,account_id,side,amount,party_id) VALUES($1,$2,$3,$4,$5,$6,$7)',[A,j.id,i+1,account,side,amount,party||null]);
      c.fixturePostings.push([A,j.id]);
      if(complete){
        await c.query("INSERT INTO audit_events(tenant_id,actor_id,intent_id,action,resource,resource_id,request_id,outcome) VALUES($1,$2,$3,'post','journal',$4,$5,'SUCCESS')",[A,member(1),intent.id,j.id,randomUUID()]);
        await c.query("INSERT INTO outbox_events(tenant_id,intent_id,event_type,subject_id) VALUES($1,$2,'JournalPosted',$3)",[A,intent.id,j.id]);
      }
      return j.id;
    }
    const sale=[[a.ar,'DEBIT',100,a.party],[a.revenue,'CREDIT',100]];
    await rejects(()=>tx(c=>post(c,[sale[0]])),['23514'],'unbalanced journal rolls back at commit');
    await rejects(()=>tx(c=>post(c,[[a.ar,'DEBIT',0]])),['23514'],'nonpositive line rejected');
    await rejects(()=>tx(c=>post(c,[[b.cash,'DEBIT',1]])),['23503'],'cross-tenant journal account');
    await rejects(()=>tx(c=>post(c,sale,{complete:false})),['23514'],'incomplete audit/outbox rolls back');
    await tx(async c=>{assert.equal((await one(c,'SELECT count(*)::int AS n FROM operation_intents')).n,0);});
    const issue=await tx(async c=>{
      const draft=(await insertDraft(c,A,a.party,member(1))).id;await line(c,A,draft);
      const journal=await post(c,sale);
      const number=(await one(c,'UPDATE document_series SET last_value=last_value+1 WHERE tenant_id=$1 AND id=$2 RETURNING last_value',[A,a.series])).last_value;
      await c.query("UPDATE invoices SET journal_id=$3,series_id=$4,number=$5,customer_snapshot='Original customer',issued_at=now() WHERE tenant_id=$1 AND id=$2",[A,draft,journal,a.series,number]);
      return {id:draft,journal};
    });
    await rejects(()=>tx(c=>c.query('UPDATE invoice_lines SET quantity=2 WHERE invoice_id=$1',[issue.id])),['23514'],'issued lines immutable');
    await rejects(()=>tx(c=>c.query('DELETE FROM journal_lines WHERE journal_id=$1',[issue.journal])),['23514'],'posted lines immutable');
    async function collect(c,target,amount,applied){
      const journal=await post(c,[[a.cash,'DEBIT',amount],[a.ar,'CREDIT',amount,a.party]]);
      const p=await one(c,"INSERT INTO payments(tenant_id,party_id,method_id,journal_id,direction,book_date,amount) VALUES($1,$2,$3,$4,'IN',$5,$6) RETURNING id",[A,a.party,a.method,journal,today,amount]);
      await c.query('INSERT INTO allocations(tenant_id,payment_id,invoice_id,journal_id,amount) VALUES($1,$2,$3,$4,$5)',[A,p.id,target,journal,applied]);
      return {id:p.id,journal};
    }
    await rejects(()=>tx(c=>collect(c,foreignInvoice,10,10)),['23503'],'cross-tenant allocation target');
    await rejects(()=>tx(c=>collect(c,issue.id,80,90)),['23514'],'payment over-allocation');
    await race(()=>tx(c=>collect(c,issue.id,60,60)),'competing allocations accept one effect');
    const receipt=await tx(c=>one(c,'SELECT id,journal_id AS journal FROM payments WHERE tenant_id=$1',[A]));
    await rejects(()=>tx(c=>c.query('INSERT INTO allocations(tenant_id,payment_id,invoice_id,journal_id,amount) VALUES($1,$2,$3,$4,1)',[A,receipt.id,issue.id,receipt.journal])),['23514'],'late allocation cannot reuse a committed posting');
    const reversal=()=>tx(async c=>{
      const j=await post(c,[[a.cash,'CREDIT',60],[a.ar,'DEBIT',60,a.party]],{reverse:receipt.journal,reason:'Fixture correction'});
      await c.query('INSERT INTO allocations(tenant_id,payment_id,invoice_id,journal_id,undo_of_id,amount) SELECT tenant_id,payment_id,invoice_id,$1,id,amount FROM allocations WHERE payment_id=$2 AND undo_of_id IS NULL',[j,receipt.id]);return j;
    });
    await race(reversal,'competing full reversals preserve original');
    await tx(async c=>assert.equal(Number((await one(c,'SELECT sum(CASE WHEN undo_of_id IS NULL THEN amount ELSE -amount END) AS applied FROM allocations WHERE invoice_id=$1',[issue.id])).applied),0));
    // Exercise the outgoing path with an unpaid supplier cost and partial settlement.
    await tx(async c=>{
      const supplier=(await readMaster(c,'parties',"kind='SUPPLIER'")).id;
      const cost=(await readMaster(c,'accounts',"code='500'")).id;
      const payable=(await readMaster(c,'accounts',"code='210'")).id;
      const accrual=await post(c,[[cost,'DEBIT',70],[payable,'CREDIT',70,supplier]]);
      const expense=await one(c,"INSERT INTO expenses(tenant_id,category_id,creator_id,supplier_id,journal_id,book_date,amount,description) VALUES($1,$2,$3,$4,$5,$6,70,'Fixture supplies') RETURNING id",[A,a.category,member(1),supplier,accrual,today]);
      const disbursement=await post(c,[[payable,'DEBIT',35,supplier],[a.cash,'CREDIT',35]]);
      const payment=await one(c,"INSERT INTO payments(tenant_id,party_id,method_id,journal_id,direction,book_date,amount) VALUES($1,$2,$3,$4,'OUT',$5,35) RETURNING id",[A,supplier,a.method,disbursement,today]);
      await c.query('INSERT INTO allocations(tenant_id,payment_id,expense_id,journal_id,amount) VALUES($1,$2,$3,$4,35)',[A,payment.id,expense.id,disbursement]);
    });
    console.log('PASS posted expense, supplier disbursement and partial payable settlement');
    await rejects(()=>tx(c=>c.query('UPDATE document_series SET last_value=0 WHERE tenant_id=$1 AND id=$2',[A,a.series])),['23514'],'issued number stream cannot rewind');
    const key=randomUUID();await race(()=>tx(c=>post(c,sale,{key})),'duplicate intent commits once');
    async function nextNumber(){
      for(let i=0;i<5;i++)try{return await tx(async c=>(await one(c,'UPDATE document_series SET last_value=last_value+1 WHERE tenant_id=$1 AND id=$2 RETURNING last_value',[A,a.series])).last_value);}
      catch(e){if(e.code!=='40001'||i===4)throw e;}
    }
    assert.equal(new Set(await Promise.all([nextNumber(),nextNumber()])).size,2);
    console.log('PASS positive postings, audit/outbox, receipt, full unwind, sequence contention and scoped EXPLAIN');
    const catalog=await one(owner,"SELECT count(*)::int AS policies FROM pg_policies WHERE schemaname='public'");
    const tenantScope=await one(owner,"SELECT count(*)::int AS n FROM pg_policies WHERE schemaname='public' AND policyname='tenant_scope'");
    const migratorLookup=await one(owner,"SELECT count(*)::int AS n FROM pg_policies WHERE schemaname='public' AND policyname LIKE 'migrator_%' AND roles=ARRAY['kf_migrator']::name[] AND cmd='SELECT'");
    const forced=await one(owner,"SELECT count(*)::int AS n FROM pg_class WHERE relnamespace='public'::regnamespace AND relrowsecurity AND relforcerowsecurity");
    assert.equal(forced.n,30);assert.equal(tenantScope.n,30);assert.equal(migratorLookup.n,5);assert.equal(catalog.policies,41);
    assert.equal((await one(owner,"SELECT count(*)::int AS n FROM pg_policies WHERE schemaname='public' AND policyname IN ('console_read','console_transition') AND roles=ARRAY['kf_migrator']::name[]")).n,6);
    console.log('PASS 30 forced tenant policies (+5 narrow lookups and 6 console policies)');
    const metaPath=new URL('../../docs/database/erd/schema-metadata.json',import.meta.url);
    if(fs.existsSync(metaPath)){
      const meta=JSON.parse(fs.readFileSync(metaPath,'utf8'));
      const live=(await owner.query("SELECT table_name,column_name FROM information_schema.columns WHERE table_schema='public' AND table_name <> '_prisma_migrations'")).rows;
      assert.deepEqual(live.map(r=>r.table_name+'.'+r.column_name).sort(),meta.tables.flatMap(t=>t.columns.map(c=>t.name+'.'+c.name)).sort());
      const fks=(await owner.query("SELECT conname FROM pg_constraint WHERE connamespace='public'::regnamespace AND contype='f'")).rows;
      assert.deepEqual(fks.map(r=>r.conname).sort(),meta.relations.map(r=>r.name).sort());
      const indexes=(await owner.query("SELECT indexname FROM pg_indexes WHERE schemaname='public' AND tablename <> '_prisma_migrations'")).rows;
      assert.deepEqual(indexes.map(r=>r.indexname).sort(),meta.tables.flatMap(t=>[t.primary.name,...t.indexes.map(i=>i.name)]).sort());
      const triggers=(await owner.query("SELECT c.relname || '.' || t.tgname AS name FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid WHERE c.relnamespace='public'::regnamespace AND NOT t.tgisinternal")).rows;
      assert.deepEqual(triggers.map(r=>r.name).sort(),meta.triggers.map(r=>r.table+'.'+r.name).sort());
      console.log('PASS migrated columns, FKs, indexes and triggers match ERD metadata');
    }
  } finally {await prisma.$disconnect();await app.end();await worker.end();}
}

