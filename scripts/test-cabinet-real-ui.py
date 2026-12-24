from __future__ import annotations
import json, os, subprocess, sys, tempfile, pathlib
from playwright.sync_api import sync_playwright
ROOT=pathlib.Path(__file__).resolve().parent.parent
EDGE=pathlib.Path(r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe")
if not EDGE.exists():
    raise RuntimeError("Installed Edge not found; no downloads attempted")
NODE=r"""
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
const root=process.cwd();
const {startConsoleServer}=await import(pathToFileURL(path.join(root,'console','server.mjs')).href);
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'sl-cabinet-real-ui-'));
const filesDir=path.join(tmp,'files'),stateDir=path.join(tmp,'state');
fs.mkdirSync(filesDir,{recursive:true});fs.mkdirSync(stateDir,{recursive:true});
for(let i=0;i<13;i++)fs.writeFileSync(path.join(filesDir,'fixture-'+i+'.txt'),'synthetic '+i);
const passphrase=crypto.randomBytes(24).toString('hex');
const cfg={characterId:'cetus',selfName:'Cetus',console:{instanceId:'cetus',cookieName:'sl_cabinet_ui_test',host:'127.0.0.1',port:0,passphrase},qq:{enabled:false},snowluma:{enabled:false}};
const noop=()=>{};
const app={getConfig:()=>cfg,paths:{root:tmp,dataDir:tmp,stateDir,filesDir,publicDir:path.join(root,'console','public')},logger:{info:noop,warn:noop,error:noop,audit:noop},eventBus:{status:()=>({})},memoryService:{stats:()=>({topics:0})},qqWs:{status:()=>({})},onebot:{checkLoginStatus:async()=>({ok:false,enabled:false,loggedIn:false})}};
const srv=await startConsoleServer(app,{portOverride:0,hostOverride:'127.0.0.1'});let closing=false;
async function close(){if(closing)return;closing=true;try{await Promise.race([srv.close(),new Promise(r=>setTimeout(r,1000))]);}catch{}if(path.basename(tmp).startsWith('sl-cabinet-real-ui-')&&path.resolve(tmp).startsWith(path.resolve(os.tmpdir())+path.sep))fs.rmSync(tmp,{recursive:true,force:true});process.exit(0)}
process.stdin.resume();process.stdin.on('data',()=>void close());process.stdin.on('end',()=>void close());process.stdout.write('CAB_READY '+JSON.stringify({url:srv.url,passphrase})+'\n');
"""
proc=subprocess.Popen(["node","--input-type=module","-e",NODE],cwd=str(ROOT),stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,text=True,encoding="utf-8",creationflags=getattr(subprocess,"CREATE_NO_WINDOW",0))
try:
    info=None
    for line in proc.stdout:
        if line.startswith("CAB_READY "):
            info=json.loads(line[len("CAB_READY "):]);break
    if not info: raise RuntimeError("Synthetic server not ready")
    with sync_playwright() as p:
        browser=p.chromium.launch(executable_path=str(EDGE),headless=True,args=["--no-first-run","--disable-background-networking"])
        try:
            page=browser.new_page(accept_downloads=True)
            page.goto(info["url"]+"/",wait_until="domcontentloaded")
            page.locator("#loginForm").wait_for(state="visible",timeout=12000)
            page.fill("#code",info["passphrase"])
            page.click("#submitBtn")
            page.locator("#mainNav [data-nav-group='affairs']").wait_for(state="visible",timeout=20000)
            assert not page.locator("body").evaluate("el=>el.classList.contains('dev-mode')")
            page.locator("#mainNav [data-nav-group='affairs']").click()
            page.locator("[data-open-panel='cabinet']").first.click()
            page.locator("#cabFileList").wait_for(state="visible",timeout=15000)
            assert page.locator("#cabFileList .js-cab-trash").count()==13
            payload=bytes([0,1,255,128,0,2])
            page.locator("#cabUploadInput").set_input_files({"name":"cabinet-ui-fixture.bin","mimeType":"application/octet-stream","buffer":payload})
            page.locator("#cabUploadBtn").click()
            selector="#cabFileList .js-cab-trash[data-name='cabinet-ui-fixture.bin']"
            page.locator(selector).wait_for(state="visible",timeout=15000)
            page.locator("#cabSearch").fill("cabinet-ui-fixture")
            assert page.locator("#cabFileList .js-cab-trash").count()==1
            with page.expect_download() as dl:
                page.locator("#cabFileList a[download]").click()
            assert pathlib.Path(dl.value.path()).read_bytes()==payload
            page.locator(selector).click();page.locator(".js-dlg-cancel").click()
            assert page.locator(selector).count()==1
            page.locator(selector).click();page.locator(".js-dlg-ok").click()
            page.locator(selector).wait_for(state="detached",timeout=15000)
            page.locator(".js-cab-restore[data-name='cabinet-ui-fixture.bin']").click()
            # Some restore flows also confirm.
            ok=page.locator(".js-dlg-ok")
            if ok.count() and ok.is_visible(): ok.click()
            page.locator(selector).wait_for(state="visible",timeout=15000)
            print("Real Edge cabinet UI: simple-mode navigation, all 13 files, binary upload/download, search, canceled trash, trash/restore PASS")
        finally:
            browser.close()
finally:
    if proc.poll() is None:
        proc.stdin.write("stop\n");proc.stdin.flush()
        try:proc.wait(timeout=10)
        except subprocess.TimeoutExpired:proc.terminate();proc.wait(timeout=5)
