// Per-user named pipe. The heavy queue already serializes callers across roles.
// No filenames, role IDs, environment credentials or transcripts enter discovery.
import net from 'node:net';
import { spawn } from 'node:child_process';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createInterface } from 'node:readline';

const error = code => Object.assign(new Error('media.' + code), {code:'media.' + code});
const proof = (secret, tag, nonce) => createHmac('sha256',secret).update(tag+nonce).digest('hex');
const matches = (a,b) => /^[a-f0-9]{64}$/.test(a) && timingSafeEqual(Buffer.from(a), Buffer.from(b));

function line(socket, limit) {
  return new Promise((resolve,reject) => {
    let size=0;
    const chunks=[];
    function finish(err, value) {
      socket.off('data',read);
      socket.off('close',closed);
      if (err) reject(err); else resolve(value);
    }
    function closed() { finish(error('worker_closed')); }
    function read(chunk) {
      size+=chunk.length;
      if (size>limit) return finish(error('oversize'));
      chunks.push(chunk);
      if (chunk.includes(10)) finish(null,Buffer.concat(chunks).toString('utf8').trim());
    }
    socket.on('data',read);
    socket.once('close',closed);
  });
}

async function listen(name,spec) {
  let child, output, active, idle;
  function stop() {
    clearTimeout(idle);
    if (server.listening) server.close();
    active?.destroy();
    if (child && child.exitCode===null && !child.killed) {
      // The Windows venv launcher can be a separate process. Close the input
      // explicitly so the Python runtime also receives EOF.
      child.stdin.destroy();
      child.kill();
    }
  }
  function arm() {
    clearTimeout(idle);
    idle=setTimeout(stop,spec.idleMs).unref();
  }
  function launch() {
    const env={HF_HUB_OFFLINE:'1',TRANSFORMERS_OFFLINE:'1',PYTHONUTF8:'1'};
    for (const key of ['SystemRoot','WINDIR','TEMP','TMP','USERPROFILE','LOCALAPPDATA','APPDATA','PATH']) {
      if (process.env[key]) env[key]=process.env[key];
    }
    child=spawn(spec.executable,spec.args,{windowsHide:true,env,stdio:['pipe','pipe','ignore']});
    child.on('error',stop);
    child.once('exit',stop);
    child.stdin.on('error',stop);
    child.stdout.on('error',stop);
    output=createInterface({input:child.stdout});
    output.on('error',stop);
    child.unref();
    child.stdin.unref();
    child.stdout.unref();
  }
  const server=net.createServer(async socket=>{
    socket.on('error',()=>socket.destroy());
    socket.setTimeout(3000,()=>socket.destroy());
    try {
      const nonce=randomBytes(32).toString('hex');
      socket.write(nonce+'\n');
      if (!matches(await line(socket,80),proof(spec.secret,'client',nonce)) || active) return socket.destroy();
      active=socket;
      clearTimeout(idle);
      const timer=setTimeout(stop,spec.timeoutMs+1000);
      socket.once('close',()=>{
        clearTimeout(timer);
        if (active===socket) stop();
      });
      socket.setTimeout(0);
      socket.write(proof(spec.secret,'server',nonce)+'\n');
      const data=await line(socket,32*1024*1024);
      if (data.includes('\n') || data.includes('\r')) throw error('invalid_input');
      if (!child) launch();
      const answer=once(output,'line',{signal:AbortSignal.timeout(spec.timeoutMs)});
      child.stdin.write(data+'\n');
      const [raw]=await answer;
      if (socket.destroyed) return;
      const parsed=JSON.parse(raw);
      active=null;
      clearTimeout(timer);
      socket.end(JSON.stringify(parsed)+'\n');
      arm();
    } catch {
      if (active===socket) stop();
      socket.destroy();
    }
  });
  server.on('error',stop);
  server.listen({path:name,exclusive:true});
  await once(server,'listening');
  server.unref();
  arm();
}

async function dial(name, signal) {
  const socket=net.createConnection({path:name,signal});
  socket.on('error',()=>socket.destroy());
  await once(socket,'connect');
  return socket;
}

export async function requestModel(spec, payload) {
  const name='\\\\.\\pipe\\stellar-media-'+spec.pipeId;
  const deadline=AbortSignal.timeout(spec.timeoutMs);
  const signal=spec.signal ? AbortSignal.any([spec.signal,deadline]) : deadline;
  signal.throwIfAborted();
  let socket;
  try {
    try { socket=await dial(name,signal); }
    catch(e) {
      if (!['ENOENT','ECONNREFUSED'].includes(e.code) || signal.aborted) throw e;
      await listen(name,spec);
      socket=await dial(name,signal);
    }
    const nonce=await line(socket,80);
    if (!/^[a-f0-9]{64}$/.test(nonce)) throw error('identity');
    socket.write(proof(spec.secret,'client',nonce)+'\n');
    if (!matches(await line(socket,80),proof(spec.secret,'server',nonce))) throw error('identity');
    socket.write(JSON.stringify(payload)+'\n');
    const result=JSON.parse(await line(socket,8*1024*1024));
    if (result?.ok!==true) throw error('inference_failed');
    return result;
  } catch {
    throw error(deadline.aborted?'model_timeout':signal.aborted?'cancelled':'worker_unavailable');
  } finally { socket?.destroy(); }
}
