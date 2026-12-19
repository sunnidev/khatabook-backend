// Set CHROME_PATH and MERMAID_MODULE (an installed ES module exporting the Mermaid API).
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
const dir=fileURLToPath(new URL('../../docs/database/erd/',import.meta.url));
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'khataflow-erd-'));
const browser=spawn(process.env.CHROME_PATH||'C:/Program Files/Google/Chrome/Application/chrome.exe',['--headless=new','--allow-file-access-from-files','--disable-extensions','--disable-background-networking','--disable-sync','--no-first-run','--disable-gpu','--remote-debugging-pipe','--user-data-dir='+path.join(tmp,'profile'),'about:blank'],{stdio:['ignore','ignore','ignore','pipe','pipe'],windowsHide:true});
const exit=new Promise(resolve=>browser.once('exit',resolve)),pending=new Map();let seq=0,session,buffer='';
browser.stdio[4].setEncoding('utf8');browser.stdio[4].on('data',chunk=>{buffer+=chunk;let pos;while((pos=buffer.indexOf('\0'))>=0){const msg=JSON.parse(buffer.slice(0,pos));buffer=buffer.slice(pos+1);const complete=pending.get(msg.id);if(complete){pending.delete(msg.id);complete(msg);}}});
async function send(method,params={}){return new Promise((resolve,reject)=>{const id=++seq;const timer=setTimeout(()=>reject(Error(method+' timeout')),60000);pending.set(id,m=>{clearTimeout(timer);return m.error?reject(Error(m.error.message)):resolve(m.result);});browser.stdio[3].write(JSON.stringify({id,method,params,sessionId:session})+'\0');});}
async function js(expression){const r=await send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description||r.exceptionDetails.text);return r.result.value;}
async function open(file,ready){await send('Page.navigate',{url:pathToFileURL(file).href});for(let i=0;i<120;i++){if(await js(ready))return;await new Promise(r=>setTimeout(r,100));}throw Error('Page did not load '+file);}
try{
  const {targetId}=await send('Target.createTarget',{url:'about:blank'});session=(await send('Target.attachToTarget',{targetId,flatten:true})).sessionId;
  await open(path.join(dir,'index.html'),"document.querySelectorAll('.card').length>0");
  const meta=JSON.parse(fs.readFileSync(path.join(dir,'schema-metadata.json')));
  assert.deepEqual(await js("JSON.parse(document.getElementById('schema').textContent)"),meta);
  assert.equal(await js("document.querySelectorAll('.wire').length"),meta.relations.length);
  async function filter(id,value){await js("by("+JSON.stringify(id)+").value="+JSON.stringify(value)+";by("+JSON.stringify(id)+").dispatchEvent(new Event('input'))");}
  await filter('query','invoice_lines');assert.equal(await js("document.querySelectorAll('.card').length"),1);
  await js("document.querySelector('.card summary').click()");assert(await js("document.querySelector('.card details').open"));
  await filter('query','');await filter('domain','Payments');assert(await js("visible().every(t=>t.domain==='Payments')"));
  await filter('kind','Detail');assert.equal(await js("visible()[0].name"),'allocations');
  await js("by('reset').click();by('list').querySelectorAll('button')[0].click()");assert(await js("document.querySelectorAll('.hot').length>0"));
  await filter('scope','Global');assert(await js("visible().every(t=>t.scope==='Global')"));await filter('release','Future');assert.equal(await js("visible().length"),meta.future.length);
  await js("by('reset').click();by('less').click();by('more').click();by('theme').click()");assert(await js("Math.abs(scale-1)<0.001 && document.body.classList.contains('dark')"));
  await js("by('viewport').scrollTo(0,0);by('panRight').click()");assert(await js("by('viewport').scrollLeft>0"));
  await send('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:false});assert(await js("document.documentElement.scrollWidth<=innerWidth"));
  console.log('PASS offline embedded schema, complete edge count, table search, details, relationship highlighting, domain/class/scope/release filters, zoom, reset, theme, pan and 390px layout');
  if(!process.env.MERMAID_MODULE)throw Error('MERMAID_MODULE required for rendering');
  const page=path.join(tmp,'mermaid.html');fs.writeFileSync(page,'<!doctype html><body><script type="module">import * as bundle from '+JSON.stringify(pathToFileURL(process.env.MERMAID_MODULE).href)+';window.api=Object.values(bundle).find(x=>x && typeof x.render==="function" && typeof x.parse==="function");api.initialize({startOnLoad:false,securityLevel:"strict",maxEdges:200,maxTextSize:150000});</script>');
  await open(page,"!!window.api");
  for(const name of fs.readdirSync(dir).filter(n=>n.endsWith('_ERD.md'))){
    const body=fs.readFileSync(path.join(dir,name),'utf8').split('```mermaid')[1].split('```')[0].trim();
    const svg=await js('(async()=>{const source='+JSON.stringify(body)+';await api.parse(source);return (await api.render("physical",source)).svg;})()');
    assert.match(svg,/<svg[\s\S]+viewBox=/);assert(!svg.includes('Syntax error in text'),name);
    fs.writeFileSync(path.join(dir,name.replace('.md','.svg')),svg);console.log('PASS '+name);
  }
  const consoleDir=path.resolve(dir,'../../backend/platform/diagrams');
  if(fs.existsSync(consoleDir))for(const file of fs.readdirSync(consoleDir).filter(n=>n.endsWith('.mmd'))){
    const body=fs.readFileSync(path.join(consoleDir,file),'utf8');
    const svg=await js('(async()=>{const source='+JSON.stringify(body)+';await api.parse(source);return (await api.render("workflow",source)).svg;})()');
    assert.match(svg,/<svg[\s\S]+viewBox=/);
    assert(!svg.includes('Syntax error in text'),file);
    fs.writeFileSync(path.join(consoleDir,file.replace('.mmd','.svg')),svg);console.log('PASS '+file);
  }
}finally{
  try{session=undefined;await send('Browser.close')}catch{browser.kill();}
  await exit;
  const resolved=fs.realpathSync(tmp);
  if(path.dirname(resolved).toLowerCase()===fs.realpathSync(os.tmpdir()).toLowerCase() && path.basename(resolved).startsWith('khataflow-erd-'))fs.rmSync(resolved,{recursive:true,force:true,maxRetries:4,retryDelay:150});
}
