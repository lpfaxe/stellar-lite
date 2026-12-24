import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { assertValidDataDir } from '../paths.js';
import {isHardenedSddl, trustedPowerShellEnv} from '../../scripts/local-backup.mjs';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const run = promisify(execFile);
async function inspectDirectoryAcl(p) {
  const {exe,env} = trustedPowerShellEnv();
  const cmd = "$ErrorActionPreference='Stop';[Security.Principal.WindowsIdentity]::GetCurrent().User.Value;[IO.Directory]::GetAccessControl($env:SL_WATCH_PATH).GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]'Owner,Access')";
  const {stdout}=await run(exe,['-NoProfile','-NonInteractive','-Command',cmd],{
    windowsHide:true, timeout:15000, env:{...env,SL_WATCH_PATH:p}
  });
  const [sid,sddl]=stdout.trim().split(/\r?\n/);
  return isHardenedSddl(sddl,sid);
}

// In production the launcher supplies the role home. Never inherit repo/data ACLs.
export function privateRoot(home = process.env.STELLAR_LITE_HOME) {
  if (home !== undefined && home !== '') {
    assertValidDataDir(home, 'privateRoot.home');
  }
  return path.join(home || path.join(os.homedir(), '.stellar-lite-local'), 'video-watch-cache');
}
export async function ensurePrivateTree(dir, inspect = inspectDirectoryAcl) {
  const target = path.resolve(dir);
  const route = [];
  for (let p=target; ; p=path.dirname(p)) {
    route.unshift(p);
    if (p===path.dirname(p)) break;
  }
  let existing = null;
  for (const p of route) {
    const st = fs.lstatSync(p, {throwIfNoEntry:false});
    if (!st) break;
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error('video.unsafe_directory');
    existing = p;
  }
  const check = async p => {
    const st = fs.lstatSync(p);
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('video.unsafe_directory');
    if (process.platform === 'win32') {
      if (!(await inspect(p)).ok) throw new Error('video.acl_unverified');
    } else if ((st.mode & 0o077) || st.uid !== process.getuid()) throw new Error('video.acl_unverified');
  };
  await check(existing);
  for (const p of route.slice(route.indexOf(existing)+1)) {
    try { fs.mkdirSync(p, {mode:0o700}); } catch(e) { if(e.code!=='EEXIST') throw e; }
    await check(p);
  }
  return target;
}
