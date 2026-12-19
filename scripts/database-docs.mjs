// Regenerate review artifacts in a full KhataFlow workspace after a migration review.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
const backend=fileURLToPath(new URL('../',import.meta.url));
const dir=path.resolve(backend,'../docs/database'),erd=path.join(dir,'erd');
const read=f=>fs.readFileSync(f,'utf8').replace(/\r/g,'');
const write=(f,s)=>fs.writeFileSync(path.join(dir,f),s.trimEnd()+'\n');
const schema=read(path.join(backend,'prisma/schema.prisma'));
const migrationDir=path.join(backend,'prisma/migrations');
const sql=fs.readdirSync(migrationDir,{withFileTypes:true}).filter(d=>d.isDirectory()).sort((a,b)=>a.name.localeCompare(b.name)).map(d=>read(path.join(migrationDir,d.name,'migration.sql'))).join('\n');
const names=s=>[...s.matchAll(/"([^"]+)"/g)].map(x=>x[1]);
const enums=[...sql.matchAll(/CREATE TYPE "(\w+)" AS ENUM \(([^)]+)\)/g)].map(m=>({name:m[1],values:m[2].split(', ').map(x=>x.slice(1,-1))}));
const tables=[],relations=[];
const models=[...schema.matchAll(/\/\/\/ ([^\n]+)\nmodel (\w+) \{\n([\s\S]*?)\n\}/g)];
for(const m of sql.matchAll(/CREATE TABLE "(\w+)" \(\n([\s\S]*?)\n\);/g)){
  const [,name,body]=m, model=models.find(v=>v[3].includes('@@map("'+name+'")'));assert(model,name);
  const [domain,classification,purpose]=model[1].split(' | ');
  const pk=body.match(/CONSTRAINT "(\w+)" PRIMARY KEY \(([^)]+)\)/);
  const columns=[...body.matchAll(/^\s*"(\w+)"\s+(.+?),?$/gm)].map(c=>{
    const attr=c[2].replace(/,$/,'');const field=model[3].split('\n').find(l=>l.includes('@map("'+c[1]+'")')||l.trim().split(/\s+/)[0]===c[1]);assert(field,c[1]);
    return {name:c[1],field:field.trim().split(/\s+/)[0],type:attr.split(/ NOT NULL| DEFAULT/)[0].replaceAll('"',''),required:attr.includes(' NOT NULL'),default:attr.split(' DEFAULT ')[1]||null,pk:names(pk[2]).includes(c[1])};
  });
  tables.push({name,model:model[2],domain,classification,purpose,scope:name==='tenants'||columns.some(c=>c.name==='tenant_id')?'Tenant':'Global',status:'MVP',columns,primary:{name:pk[1],columns:names(pk[2])},indexes:[],checks:[]});
}
assert.equal(tables.length,models.length);
const table=n=>{const t=tables.find(t=>t.name===n);assert(t,n);return t};
for(const m of sql.matchAll(/ALTER TABLE "(\w+)" ADD COLUMN "(\w+)"\s+([^;]+);/g)){
  const [,name,col,raw]=m, t=table(name), model=models.find(v=>v[2]===t.model);assert(model,name);
  const attr=raw.trim(), field=model[3].split('\n').find(l=>l.includes('@map("'+col+'")')||l.trim().split(/\s+/)[0]===col);assert(field,name+'.'+col);
  t.columns.push({name:col,field:field.trim().split(/\s+/)[0],type:attr.split(/ NOT NULL| DEFAULT/)[0].replaceAll('"',''),required:attr.includes(' NOT NULL'),default:attr.split(' DEFAULT ')[1]||null,pk:false});
}
for(const m of sql.matchAll(/ALTER TABLE "(\w+)" ADD CONSTRAINT "(\w+)" FOREIGN KEY \((.+?)\) REFERENCES "(\w+)"\((.+?)\) ON DELETE (\w+) ON UPDATE (\w+)/g)){
  relations.push({child:m[1],name:m[2],columns:names(m[3]),parent:m[4],references:names(m[5]),onDelete:m[6],onUpdate:m[7]});
}
for(const m of sql.matchAll(/CREATE (UNIQUE )?INDEX "?([\w]+)"? ON "?([\w]+)"?\s*\(([^)]+)\)(?: WHERE ([^;]+))?;/g)){
  table(m[3]).indexes.push({name:m[2],unique:!!m[1],columns:m[4].replaceAll('"','').split(',').map(s=>s.trim()),predicate:m[5]||null});
}
for(const m of sql.matchAll(/ALTER TABLE (\w+) ADD CONSTRAINT (\w+) CHECK \((.+)\);/g))table(m[1]).checks.push({name:m[2],expression:m[3]});
for(const r of relations){
  const t=table(r.child);r.optional=r.columns.some(n=>!t.columns.find(c=>c.name===n).required);
  r.one=t.primary.columns.join()===r.columns.join()||t.indexes.some(i=>!i.predicate&&i.unique&&i.columns.join()===r.columns.join());
  r.columns.forEach((n,i)=>{assert(t.columns.some(c=>c.name===n));assert(table(r.parent).columns.some(c=>c.name===r.references[i]));});
}
// Cross-check both directions before publishing metadata from the migration.
for(const t of tables){
  const block=models.find(m=>m[2]===t.model)[3];
  const fields=block.trim().split('\n').map(line=>line.trim()).filter(line=>line && !line.startsWith('@@') && !line.startsWith('//'));
  const scalars=fields.filter(line=>!line.includes('@relation('));
  assert.equal(scalars.length,t.columns.length,t.model+' scalar count');
  for(const c of t.columns){
    const line=scalars.find(s=>s.split(/\s+/)[0]===c.field);assert(line,t.model+'.'+c.field);
    const type=line.split(/\s+/)[1];
    assert.equal(!type.endsWith('?'),c.required,t.model+'.'+c.field+' nullability');
    const native=line.match(/@db\.(\w+)(?:\(([^)]+)\))?/);
    const scalar=type.replace('?','');
    const mapped=native?native[1].toUpperCase()+(native[2]?'('+native[2].replace(/\s/g,'')+')':''):
      ({String:'TEXT',Int:'INTEGER',BigInt:'BIGINT',Boolean:'BOOLEAN',Json:'JSONB'}[scalar]||scalar.replace(/(?!^)[A-Z]/g,v=>'_'+v).toLowerCase());
    assert.equal(mapped,c.type.replace(/\s/g,''),t.model+'.'+c.field+' PostgreSQL type');
  }
  const declared=fields.filter(l=>l.includes('fields: [')).map(l=>{
    const [,parent,col,ref]=l.match(/^\w+\s+(\w+)\??\s+@relation\(.*?fields: \[([^\]]+)\], references: \[([^\]]+)\]/);
    const p=tables.find(x=>x.model===parent);assert(p,parent);
    const physical=(s,tab)=>s.split(',').map(f=>tab.columns.find(c=>c.field===f.trim()).name).join(',');
    return physical(col,t)+' -> '+p.name+' '+physical(ref,p);
  }).sort();
  assert.deepEqual(declared,relations.filter(r=>r.child===t.name).map(r=>r.columns.join(',')+' -> '+r.parent+' '+r.references.join(',')).sort(),t.name+' schema FKs');
}
for(const t of tables)for(const c of t.columns){
  c.foreignKeys=relations.filter(r=>r.child===t.name&&r.columns.includes(c.name)).map(r=>r.name);
  c.uniqueKeys=t.indexes.filter(i=>i.unique&&i.columns.includes(c.name)).map(i=>i.name);
}
const triggers=[...sql.matchAll(/CREATE (?:CONSTRAINT )?TRIGGER (\w+) (.+?) ON (\w+) (.*?)FOR EACH ROW EXECUTE FUNCTION (\w+)\([^;]*\)/g)].map(m=>({name:m[1],when:m[2],table:m[3],deferred:m[4].includes('DEFERRED'),fn:m[5]}));
const functions=[...sql.matchAll(/CREATE FUNCTION (?:public\.)?(\w+)\(/g)].map(m=>m[1]);
const policies=[...sql.matchAll(/CREATE POLICY (\w+) ON (\w+)(?:\s+FOR\s+\w+)?(?:\s+TO\s+[\w,\s]+)?\s+USING \(([\s\S]+?)\)(?:\s+WITH CHECK|;)/g)].map(m=>({name:m[1],table:m[2],predicate:m[3].replace(/\s+/g,' ').trim()}));
const future=['Support authorization','Period policy','Attachment','Reminder','Local intent','Sync cursor','Change marker','Plan','Subscription','Provider event'];
const meta={version:'2026-12-19.1',tables,relations,enums,triggers,functions,policies,future};
write('erd/schema-metadata.json',JSON.stringify(meta,null,2));
const html=read(path.join(erd,'index.html'));write('erd/index.html',html.replace(/(<script id="schema" type="application\/json">)[\s\S]*?(<\/script>)/,(_,start,end)=>start+JSON.stringify(meta).replaceAll('<','\\u003c')+end));
const esc=x=>String(x??'—').replaceAll('|','\\|').replaceAll('\n',' ');
const md=(headers,rows)=>'| '+headers.join(' | ')+' |\n| '+headers.map(()=>'---').join(' | ')+' |\n'+rows.map(row=>'| '+row.map(esc).join(' | ')+' |').join('\n');
const descriptions={id:'Opaque database-issued row identity.',tenant_id:'Owning business. Include it in every owned relationship and lookup.',book_date:'Accounting day recorded separately from UTC event time.',amount:'Exact positive monetary amount in book currency.',total:'Document amount reconciled to frozen line totals on issue.',line_total:'Exact extended amount retained at issue.',digest:'Verifier digest. Only the credential holder sees the original proof.',password_hash:'Encoded Argon2id verifier with algorithm and cost parameters.',currency:'Three-character functional currency. PKR for this baseline.',number:'Issued identifier within the selected tenant series.',fingerprint:'Canonical request digest used to distinguish replay from conflicting reuse.',client_key:'Stable client-generated command identity.',resource_id:'Historical subject identifier. Resource and action label provide audit context.',subject_id:'Committed subject identifier carried in a versioned event envelope.',filters:'Bounded report selection frozen at the request cut-off.',reverse_of_id:'Original journal offset by this full correction.',undo_of_id:'Original allocation released by a compensating row.',version:'Optimistic revision checked before mutation.',customer_snapshot:'Customer display name captured when the invoice was issued.',last_value:'Most recently allocated series value, advanced under row lock.',scope:'Permission or session audience.',control:'Accounting control classification for party and cash movements.',side:'Debit or credit side of this positive amount.',completed_at:'Completion evidence. Null while pending.',published_at:'Publication acknowledgement or announcement publication time.',lease_until:'Time after which another dispatcher may reclaim an unacknowledged event.',object_key:'Private storage locator, resolved only after authorization.',request_id:'Correlation identifier shared with the redacted request log.'};
Object.assign(descriptions,{
  "email": "Normalized mailbox for identity or invitation, or optional party contact address.",
  "locale": "Personal language preference used when selecting translated client content.",
  "theme": "Personal light or dark appearance preference.",
  "purpose": "Challenge use or address function. Restrict use to the corresponding workflow.",
  "label": "User-visible installation description for session review and revocation.",
  "audience": "Separates platform-console credentials from business-user sessions.",
  "code": "Stable code unique in its catalog or owning tenant namespace.",
  "name": "Human-readable registry, role or business master label. Historical invoice snapshots retain the issued name.",
  "slug": "Unique registry locator. Authorization still resolves the tenant UUID.",
  "status": "Current lifecycle state. Services recheck it before sensitive reads and writes.",
  "timezone": "IANA zone used to compute the business date. Preserve the posted date after configuration changes.",
  "email_notices": "Tenant membership preference for eligible external notices, subject to approved contact policy.",
  "kind": "Discriminator used for party direction, account nature or the document numbering stream.",
  "phone": "Optional party contact number. Apply field-level read and export policy.",
  "address_text": "Postal contact detail captured under the owning party.",
  "is_default": "Marks an active address as preferred for its purpose. The partial unique index allows one.",
  "prefix": "Stable printed series namespace within tenant and document kind.",
  "action": "Stable command or attributable audit action name interpreted by the owning service.",
  "description": "User-facing economic explanation or frozen line description. Redact from operational logs.",
  "reason": "Mandatory nonblank justification for a full reversal.",
  "line_no": "Positive ordinal unique within the owning invoice or journal.",
  "due_date": "Optional contractual settlement date retained with the invoice.",
  "billing_address": "Issued billing-address snapshot independent of subsequent master edits.",
  "quantity": "Positive exact units, with up to four fractional digits.",
  "unit_price": "Exact nonnegative input price per unit, stored to six fractional digits.",
  "discount": "Nonnegative monetary reduction frozen on the invoice line.",
  "tax": "Nonnegative tax amount frozen for the line under the separately approved treatment.",
  "direction": "IN for a customer receipt or OUT for a supplier disbursement.",
  "reference": "Optional external settlement reference. Never store payment credentials.",
  "resource": "Audit subject category for resolving the historical identifier.",
  "outcome": "Audit decision or result. Financial completion requires SUCCESS.",
  "event_type": "Versioned event contract name used to route post-commit work.",
  "event_version": "Positive payload-contract version used by independent consumers.",
  "attempts": "Number of relay attempts. A lease expiry permits recovery.",
  "consumer": "Stable consumer identity used in the logical effect key.",
  "destination": "Restricted recipient or destination identifier used to deduplicate delivery.",
  "title": "Platform-authored notice subject for the eligible audience.",
  "body": "Notice content subject to audience validation and client output escaping.",
  "report_kind": "Approved report identifier used to reproduce a scoped export.",
  "cutoff": "UTC snapshot boundary for consistent report generation.",
  "mime": "Media type of the generated private document.",
  "bytes": "Nonnegative stored object size for file verification.",
  "checksum": "Content digest for verification on retrieval or restore.",
  "invited_by_id": "Membership that created or last reissued the invitation. Nullable only for legacy rows, which are rejected on accept until reissued."
});
const purpose=(t,c)=> descriptions[c.name] || (c.foreignKeys.length?'References '+relations.filter(r=>r.child===t.name&&r.columns.includes(c.name)).map(r=>r.parent).join(', ')+'.':c.name.endsWith('_at')?'UTC instant of '+c.name.slice(0,-3).replaceAll('_',' ')+'.':c.name.replaceAll('_',' ')+' on '+t.model+'.');
const secret=c=>/password|digest|fingerprint/.test(c.name)?'Restricted verifier':/email|phone|address|snapshot|object_key|destination|filters/.test(c.name)?'Confidential':/amount|total|price|tax|discount/.test(c.name)?'Financial':'Internal';
const phase3=read(path.join(dir,'../architecture/API_INVENTORY.md'));
const ops=[...phase3.matchAll(/^\| (API-\d+) \| [^\n]+/gm)].map(m=>({id:m[1],fr:m[0].match(/FR-[A-Z]+-\d{3}/g)||[]}));
const domainFR={Auth:'AUTH SET',RBAC:'RBAC PLATFORM',Tenancy:'TENANT SET',Parties:'CUSTOMER SUPPLIER',Ledger:'LEDGER TXN DASH REPORT',Invoices:'INVOICE',Payments:'PAY',Expenses:'EXP',Audit:'AUDIT TXN',Infrastructure:'NOTIFY REPORT INVOICE'};
function coverage(t){const f=new Set(ops.flatMap(o=>o.fr).filter(f=>domainFR[t.domain].split(' ').includes(f.split('-')[1])));return {fr:[...f].join(', '),api:ops.filter(o=>o.fr.some(fv=>f.has(fv))).map(o=>o.id).join(', ')};}
function lifecycle(t){if(['journals','journal_lines','invoices','invoice_lines','expenses'].includes(t.name))return 'Assemble drafts, freeze posted evidence, append linked corrections.';if(['Audit','Detail','Transaction master'].includes(t.classification))return 'Retain attributable history while referenced. Changes require the parent command and authorized lifecycle.';if(t.columns.some(c=>c.name==='archived_at'))return 'Archive to exclude new use. Historical references survive.';if(t.domain==='Auth')return 'Verify or revoke under identity policy. Preserve evidence through the approved retention window.';return 'Change through the owning service. Restrict deletion while referenced and resolve retention under AQ-11.';}
write('DATABASE_TABLE_CATALOG.md','# Physical table catalog\n\n'+md(['Table','Model','Domain','Scope','Classification','Purpose','Lifecycle'],tables.map(t=>[t.name,t.model,t.domain,t.scope,t.classification,t.purpose,lifecycle(t)])));
write('DATA_DICTIONARY.md','# Physical data dictionary\n\nPK, FK and UK show membership in named keys. Compound keys apply to the full tuple. Exact key membership appears in the constraint catalog. API and requirement lists identify related domain consumers.\n\n'+tables.map(t=>'## '+t.name+' · '+t.model+'\n\n'+t.purpose+'. '+t.domain+' / '+t.scope+' / '+t.classification+'. '+lifecycle(t)+'\n\n'+coverage(t).fr+'\n\n'+coverage(t).api+'\n\n'+md(['Column','Prisma field','PostgreSQL type','Required','Default','Keys','Sensitivity','Meaning and rule'],t.columns.map(c=>[c.name,c.field,c.type,c.required?'Yes':'No',c.default,[c.pk?'PK':'',c.foreignKeys.length?'FK':'',c.uniqueKeys.length?'UK':''].filter(Boolean).join(', '),secret(c),purpose(t,c)]))).join('\n\n'));
write('ENUM_CATALOG.md','# Enumerated domains\n\n'+md(['PostgreSQL type','Values','Consumers'],enums.map(e=>[e.name,e.values.join(', '),tables.flatMap(t=>t.columns.filter(c=>c.type===e.name).map(c=>t.name+'.'+c.name)).join(', ')])));
write('RELATIONSHIP_CATALOG.md','# Foreign keys\n\nThe parent count is per child. A unique referencing tuple limits the number of children per parent to one. All other parents can have zero or many children.\n\n'+md(['Constraint','Child columns','Parent key','Parents per child','Children per parent','Delete / update'],relations.map(r=>[r.name,r.child+' ('+r.columns.join(', ')+')',r.parent+' ('+r.references.join(', ')+')',r.optional?'0..1':'1',r.one?'0..1':'0..N',r.onDelete+' / '+r.onUpdate])));
write('INDEX_CATALOG.md','# Index access paths\n\nPostgreSQL also creates one B-tree per primary key. Non-unique indexes support ordered lookups or scoped filtering. Test plans and write cost under realistic tenant skew before release.\n\n'+md(['Name','Table','Columns in order','Use'],tables.flatMap(t=>[t.primary,...t.indexes].map(i=>[i.name,t.name,i.columns.join(', '),(i===t.primary?'Primary-key lookup':i.unique?'Reject duplicate '+i.columns.join(' / '):'Filter or page '+t.name+' by '+i.columns.join(' then '))+(i.predicate?' where '+i.predicate:'')]))));
write('CONSTRAINT_CATALOG.md','# Database constraints\n\nEach PK and unique index rejects a duplicate tuple. Each FK rejects a missing parent or mismatched tenant. CHECK expressions reject false results. Required columns reject NULL. The verification suite exercises representative failures and compares metadata across the schema and migrations.\n\n'+md(['Constraint','Table','Kind','Rule or columns'],tables.flatMap(t=>[[t.primary.name,t.name,'Primary',t.primary.columns.join(', ')],...t.indexes.filter(i=>i.unique).map(i=>[i.name,t.name,'Unique',i.columns.join(', ')+(i.predicate?' where '+i.predicate:'')]),...t.checks.map(c=>[c.name,t.name,'Check',c.expression]),...relations.filter(r=>r.child===t.name).map(r=>[r.name,t.name,'Reference',r.columns.join(', ')+' → '+r.parent+' ('+r.references.join(', ')+')'])])));
write('CUSTOM_SQL_CATALOG.md','# Custom PostgreSQL objects\n\nMigrations 0002 through 0004 define these triggers, policies, CHECK expressions and conditional unique indexes. Preserve them when reviewing Prisma diffs. Every trigger runs with invoker privileges.\n\n'+md(['Trigger','On','Event','Function','Timing'],triggers.map(t=>[t.name,t.table,t.when,t.fn,t.deferred?'At commit':'Immediate']))+'\n\n'+md(['Table','RLS policy','Read and write predicate'],policies.map(p=>[p.table,p.name,p.predicate])));
const views={COMPLETE:tables.map(t=>t.name),TENANT:['Tenancy'],AUTH:['Auth'],RBAC:['RBAC','Tenancy'],PARTIES:['Parties'],LEDGER:['Ledger','Audit'],INVOICE:['Invoices'],PAYMENT:['Payments'],EXPENSE:['Expenses'],AUDIT:['Audit'],INFRASTRUCTURE:['Infrastructure']};
for(const [view,sel] of Object.entries(views)){
  const own=tables.filter(t=>sel.includes(t.name)||sel.includes(t.domain));const edges=relations.filter(r=>own.some(t=>t.name===r.child));
  const nodes=tables.filter(t=>own.includes(t)||edges.some(r=>r.parent===t.name));
  const blocks=nodes.map(t=>'  '+t.name+' {\n'+t.columns.map(c=>{
    const keys=[c.pk?'PK':'',c.foreignKeys.length?'FK':'',c.uniqueKeys.length?'UK':''].filter(Boolean).join(',');
    return '    '+c.type.replace(/[^a-zA-Z0-9_]/g,'_')+' '+c.name+' '+keys+' "'+(c.required?'required':'nullable')+'"';}).join('\n')+'\n  }');
  const lines=edges.map(r=>'  '+r.parent+' '+(r.optional?'|o':'||')+'--'+(r.one?'o|':'o{')+' '+r.child+' : "'+r.columns.join(' + ')+'"');
  write('erd/'+view+'_ERD.md','# '+view.toLowerCase()+' · physical ERD\n\n'+md(['Table','Scope','Ownership'],nodes.map(t=>[t.name,t.scope,t.classification]))+'\n\n```mermaid\nerDiagram\n'+[...blocks,...lines].join('\n')+'\n```');
}
write('erd/FUTURE_ERD.md','# Future concepts · outside the physical schema\n\nOffline replay, commercial terms and exceptional access each have separate policy gates. All nodes in this diagram are conceptual anchors.\n\n```mermaid\nerDiagram\n  business ||--o{ local_intent : partitions\n  local_intent }o--|| device_cursor : reconciles\n  business ||--o{ subscription : may_hold\n  plan ||--o{ subscription : describes\n  subscription ||--o{ provider_event : reconciles\n  business ||--o{ support_case : might_authorize\n```');
console.log('Generated '+tables.length+' physical tables and '+relations.length+' foreign keys from Prisma and migrations.');
