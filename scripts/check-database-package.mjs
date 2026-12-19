import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('../../',import.meta.url));
const read=f=>fs.readFileSync(path.join(root,f),'utf8').replace(/\r/g,'');
const rows=f=>read(f).split('\n').filter(s=>s.startsWith('| ')&&!s.startsWith('| ---')).map(s=>s.slice(1,-1).split('|').map(c=>c.trim()));
function column(file,pattern){return rows(file).map(r=>r[0]).filter(s=>s.match(pattern));}
function equalSets(actual,expected,count){assert.equal(actual.length,count);assert.equal(new Set(actual).size,count);assert.deepEqual(new Set(actual),new Set(expected));}
const dir='docs/database/',arc='docs/architecture/',trace=dir+'DATABASE_TRACEABILITY_MATRIX.md',baseTrace=arc+'ARCHITECTURE_TRACEABILITY_MATRIX.md';
for(const [pattern,count] of [[/^FR-/,38],[/^(WEB-|MOB-)/,66]]){
  equalSets(column(trace,pattern),column(baseTrace,pattern),count);
}
equalSets(column(trace,/^API-/),column(arc+'API_INVENTORY.md',/^API-/),97);
equalSets(column(trace,/^TH-/),column(arc+'THREAT_MODEL.md',/^TH-/),30);
const names=(f,i)=>rows(f).slice(1).map(r=>r[i]);
equalSets(names(dir+'DATABASE_ENTITY_INVENTORY.md',0),names(arc+'handover/CONCEPTUAL_ENTITY_INVENTORY.md',0),51);
equalSets(names(dir+'MASTER_DETAIL_DESIGN.md',1),names(arc+'handover/MASTER_DETAIL_RELATIONSHIPS.md',1),11);
equalSets(column(dir+'FINANCIAL_INVARIANT_MATRIX.md',/^FI-/),column(arc+'FINANCIAL_INVARIANTS.md',/^FI-/),12);
equalSets(column(dir+'DATABASE_OPEN_QUESTIONS.md',/^AQ-/),column(arc+'ARCHITECTURE_OPEN_QUESTIONS.md',/^AQ-/),29);
const commands=names(arc+'FINANCIAL_TRANSACTION_BOUNDARIES.md',0);
equalSets(rows(trace).map(r=>r[0]).filter(x=>commands.includes(x)),commands,10);
const meta=JSON.parse(read(dir+'erd/schema-metadata.json')),diagram=read(dir+'erd/COMPLETE_ERD.md');
const bodies=[...diagram.matchAll(/^  (\w+) \{\n([\s\S]*?)^  \}/gm)];
assert.equal(bodies.length,meta.tables.length);
for(const t of meta.tables){
  const fields=bodies.find(b=>b[1]===t.name)[2].trim().split('\n').map(l=>l.trim().split(/\s+/)[1]);
  equalSets(fields,t.columns.map(c=>c.name),t.columns.length);
}
assert.equal(diagram.split('\n').filter(l=>/^  \w+ [|o].*--/.test(l)).length,meta.relations.length);
const erds=fs.readdirSync(path.join(root,dir,'erd')).filter(f=>f.endsWith('_ERD.md'));
assert.equal(erds.length,12);
for(const f of erds)assert.match(read(dir+'erd/'+f.replace('.md','.svg')),/<svg\b/);
const phase='docs/phases/phase-04/';
for(const f of ['REQUIREMENTS','IMPLEMENTATION','CHECKLIST','TEST_REPORT','SUMMARY','NEXT_PHASE'])assert(read(phase+f+'.md').length>200);
function walk(d){return fs.readdirSync(d,{withFileTypes:true}).filter(e=>!['.git','node_modules','generated','.next','coverage','dist','test-results','playwright-report'].includes(e.name)).flatMap(e=>e.isDirectory()?walk(path.join(d,e.name)):[path.join(d,e.name)]);}
let links=0;
for(const f of walk(root).filter(f=>f.endsWith('.md')||f.endsWith('.html'))){
  const content=fs.readFileSync(f,'utf8'),pattern=f.endsWith('.md')?/\[[^\]\r\n]+\]\(([^)\r\n]+)\)/g:/\b(?:href|src)="([^"]+)"/g;
  for(const m of content.matchAll(pattern)){
    const ref=m[1].split('#')[0];if(!ref||/^(?:https?:|data:|mailto:)/.test(ref))continue;
    assert(fs.existsSync(path.resolve(path.dirname(f),ref)),path.relative(root,f)+' -> '+ref);links++;
  }
}
console.log('PASS 38 requirements, 66 screens, 97 operations, 51 concepts, 11 aggregates, 12 invariants, 10 workflows, 30 threats, 29 gates, complete physical graph, 12 SVGs, six phase records and '+links+' local links.');
