import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startPeerNode } from '../server/index.mjs';
import { renderQrSvg } from '../web/qr.js';
import { IncrementalSha256, sha256Bytes } from '../web/sha256.js';

function nodeSha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function runTests() {
  console.log('=== 1. 纯 JS 离线 SHA-256 与二维码编码测试 ===');
  for (const sample of [
    Buffer.alloc(0),
    Buffer.from('hello airlink', 'utf8'),
    Buffer.from('无损互传测试中文内容-2026', 'utf8'),
    crypto.randomBytes(2 * 1024 * 1024 + 137),
  ]) {
    const expected = nodeSha256(sample);
    const actual = sha256Bytes(sample);
    assert.equal(actual, expected, 'Pure-JS SHA-256 must match Node crypto');
  }

  // Test chunked incremental hashing matches single-shot
  const bigBuf = crypto.randomBytes(300_000);
  const inc = new IncrementalSha256();
  for (let off = 0; off < bigBuf.length; off += 4099) {
    inc.update(bigBuf.subarray(off, Math.min(bigBuf.length, off + 4099)));
  }
  assert.equal(inc.digestHex(), nodeSha256(bigBuf), 'Chunked IncrementalSha256 mismatch');

  const qrUrlSvg = renderQrSvg('http://192.168.137.1:52384/?pair=testToken1234567890');
  assert.ok(qrUrlSvg.startsWith('<svg') && qrUrlSvg.includes('<path d="M'), 'URL QR SVG invalid');
  const qrWifiSvg = renderQrSvg('WIFI:T:WPA;S:AirLink-Hotspot;P:12345678;;');
  assert.ok(qrWifiSvg.startsWith('<svg') && qrWifiSvg.includes('<path d="M'), 'Wi-Fi QR SVG invalid');
  console.log('  [PASS] SHA-256 逐比特一致 & 离线二维码生成正常');

  // Boot two isolated peer nodes on loopback
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'airlink-e2e-'));
  const dirA = path.join(tmpBase, 'peerA');
  const dirB = path.join(tmpBase, 'peerB');
  const portA = 54381;
  const portB = 54382;

  const peerA = await startPeerNode({ port: portA, strictPort: true, name: 'Windows主机-A', dataDir: dirA });
  const peerB = await startPeerNode({ port: portB, strictPort: true, name: '模拟设备-B', dataDir: dirB });

  try {
    console.log('=== 2. 鉴权边界与配对流程测试 ===');
    // Unauthenticated call must fail with 401
    const unauthRes = await fetch(`${peerB.localUrl}/api/v1/fs/roots`);
    assert.equal(unauthRes.status, 401, 'Unpaired client must get 401');

    // Wrong PIN must fail with 401
    const wrongPinRes = await fetch(`${peerB.localUrl}/api/v1/pair/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: peerA.configStore.state.deviceId, deviceName: 'Windows主机-A', platform: 'windows', pin: '000000' }),
    });
    assert.equal(wrongPinRes.status, 401, 'Wrong PIN must fail');

    // Correct 6-digit PIN succeeds immediately
    const pinRes = await fetch(`${peerB.localUrl}/api/v1/pair/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: peerA.configStore.state.deviceId,
        deviceName: 'Windows主机-A',
        platform: 'windows',
        pin: peerB.configStore.currentPin,
        requestedPermission: 'write',
      }),
    });
    assert.equal(pinRes.status, 200);
    const pairAB = await pinRes.json();
    assert.equal(pairAB.status, 'approved');
    assert.ok(pairAB.token);
    const tokenForB = pairAB.token;

    // Interactive popup approval flow: Peer B requests to pair with Peer A (read-only first, then upgraded to write)
    const popReqRes = await fetch(`${peerA.localUrl}/api/v1/pair/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: peerB.configStore.state.deviceId,
        deviceName: '模拟设备-B',
        platform: 'android',
        requestedPermission: 'write',
      }),
    });
    assert.equal(popReqRes.status, 202);
    const popReq = await popReqRes.json();
    assert.equal(popReq.status, 'pending');

    // Peer A approves as READ-ONLY first
    const approveRes = await fetch(`${peerA.localUrl}/api/v1/local/pair/respond`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId: popReq.requestId, action: 'approve', permission: 'read' }),
    });
    assert.equal(approveRes.status, 200);

    const statusRes = await fetch(`${peerA.localUrl}/api/v1/pair/status?requestId=${encodeURIComponent(popReq.requestId)}`);
    const statusData = await statusRes.json();
    assert.equal(statusData.status, 'approved');
    assert.equal(statusData.permission, 'read');
    const tokenForA = statusData.token;

    // Read-only client can list roots, but CANNOT mkdir
    const listRootsA = await fetch(`${peerA.localUrl}/api/v1/fs/roots`, {
      headers: { Authorization: `Bearer ${tokenForA}` },
    });
    assert.equal(listRootsA.status, 200);
    const roMkdir = await fetch(`${peerA.localUrl}/api/v1/fs/mkdir`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenForA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ root: 'receive', path: 'should-fail' }),
    });
    assert.equal(roMkdir.status, 403, 'Read-only client must be blocked from mkdir');

    // Upgrade client B on A to write
    await fetch(`${peerA.localUrl}/api/v1/local/clients/update`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: peerB.configStore.state.deviceId, permission: 'write' }),
    });
    console.log('  [PASS] 配对码授权、弹窗审批、只读隔离与权限升级全部通过');

    console.log('=== 3. 无损二进制互传 + SHA-256 校验 + 防覆盖 + 损坏拦截 ===');
    const originalPayload = crypto.randomBytes(2 * 1024 * 1024 + 54321);
    const expectedSha = nodeSha256(originalPayload);
    const originalMtime = Date.UTC(2025, 4, 18, 12, 30, 0);

    // Corrupted hash must be rejected with 422
    const badHashRes = await fetch(
      `${peerB.localUrl}/api/v1/transfer/send?name=${encodeURIComponent('损坏测试.bin')}&sha256=${'0'.repeat(64)}`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenForB}`, 'Content-Type': 'application/octet-stream' },
        body: originalPayload.subarray(0, 1024),
      }
    );
    assert.equal(badHashRes.status, 422, 'Mismatched SHA-256 must be rejected with 422');

    // Genuine lossless transfer with Chinese filename and nested relative folder path
    const sendRes = await fetch(
      `${peerB.localUrl}/api/v1/transfer/send?name=${encodeURIComponent('无损原图.raw')}&relPath=${encodeURIComponent('相册备份/无损原图.raw')}&mtime=${originalMtime}&sha256=${expectedSha}`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenForB}`, 'Content-Type': 'application/octet-stream' },
        body: originalPayload,
      }
    );
    assert.equal(sendRes.status, 200);
    const sendData = await sendRes.json();
    assert.equal(sendData.ok, true);
    assert.equal(sendData.verified, true);
    assert.equal(sendData.sha256, expectedSha);
    assert.equal(sendData.size, originalPayload.length);
    const savedBytes = fs.readFileSync(sendData.savedPath);
    assert.equal(Buffer.compare(savedBytes, originalPayload), 0, 'Saved file must match byte-for-byte');
    assert.ok(Math.abs(fs.statSync(sendData.savedPath).mtimeMs - originalMtime) < 2000, 'mtime should be preserved');

    // Collision-safe duplicate upload must auto-rename rather than overwrite
    const dupRes = await fetch(
      `${peerB.localUrl}/api/v1/transfer/send?name=${encodeURIComponent('无损原图.raw')}&relPath=${encodeURIComponent('相册备份/无损原图.raw')}&sha256=${expectedSha}`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenForB}`, 'Content-Type': 'application/octet-stream' },
        body: originalPayload,
      }
    );
    const dupData = await dupRes.json();
    assert.equal(dupData.fileName, '无损原图 (1).raw');
    console.log('  [PASS] 2MB+ 二进制原样无损传输、SHA-256 强制校验、时间保留与防覆盖通过');

    console.log('=== 4. 双向无线文件管理 CRUD + Range 流式读取 + 防路径穿越 ===');
    // Peer A creates folder, uploads text file, edits it, renames it, downloads range, copies & deletes on Peer B
    const mkRes = await fetch(`${peerB.localUrl}/api/v1/fs/mkdir`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenForB}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ root: 'receive', path: '无线编辑目录' }),
    });
    assert.equal(mkRes.status, 200);

    const noteContent = Buffer.from('第一行：原样文本\n第二行：无线修改测试', 'utf8');
    const upRes = await fetch(
      `${peerB.localUrl}/api/v1/fs/upload?root=receive&path=${encodeURIComponent('无线编辑目录/笔记.md')}&sha256=${nodeSha256(noteContent)}`,
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${tokenForB}`, 'Content-Type': 'application/octet-stream' },
        body: noteContent,
      }
    );
    assert.equal(upRes.status, 200);

    // Rename
    const mvRes = await fetch(`${peerB.localUrl}/api/v1/fs/move`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenForB}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        root: 'receive',
        fromPath: '无线编辑目录/笔记.md',
        toPath: '无线编辑目录/已重命名笔记.md',
      }),
    });
    assert.equal(mvRes.status, 200);

    // Range download (HTTP 206)
    const rangeRes = await fetch(
      `${peerB.localUrl}/api/v1/fs/download?root=receive&path=${encodeURIComponent('相册备份/无损原图.raw')}`,
      {
        headers: { Authorization: `Bearer ${tokenForB}`, Range: 'bytes=100-199' },
      }
    );
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get('content-encoding'), 'identity');
    const rangeChunk = Buffer.from(await rangeRes.arrayBuffer());
    assert.equal(Buffer.compare(rangeChunk, originalPayload.subarray(100, 200)), 0);

    // Path traversal attack must be blocked
    const travRes = await fetch(
      `${peerB.localUrl}/api/v1/fs/list?root=receive&path=${encodeURIComponent('../../Windows')}`,
      { headers: { Authorization: `Bearer ${tokenForB}` } }
    );
    assert.equal(travRes.status, 403, 'Path traversal must be blocked');

    // Deleting root must be blocked
    const delRootRes = await fetch(`${peerB.localUrl}/api/v1/fs/delete?root=receive&path=`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${tokenForB}` },
    });
    assert.equal(delRootRes.status, 403, 'Deleting root must be blocked');

    // Delete file succeeds
    const delRes = await fetch(
      `${peerB.localUrl}/api/v1/fs/delete?root=receive&path=${encodeURIComponent('无线编辑目录/已重命名笔记.md')}`,
      { method: 'DELETE', headers: { Authorization: `Bearer ${tokenForB}` } }
    );
    assert.equal(delRes.status, 200);

    // Reverse direction: Peer B writes a file into Peer A now that B is upgraded to write
    const revContent = Buffer.from('双向对等反向写入成功', 'utf8');
    const revUp = await fetch(
      `${peerA.localUrl}/api/v1/fs/upload?root=receive&path=${encodeURIComponent('反向写入.txt')}&sha256=${nodeSha256(revContent)}`,
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${tokenForA}`, 'Content-Type': 'application/octet-stream' },
        body: revContent,
      }
    );
    assert.equal(revUp.status, 200);
    console.log('  [PASS] 双向远程文件 CRUD、Range 流式读取与防路径穿越测试通过');

    console.log('=== 5. WebDAV Class-2 挂载、离线文档预览与封面缩略图测试 ===');
    // Root OPTIONS / & parent PROPFIND / & /dav/ required by Windows Explorer WebClient
    const rootOpt = await fetch(`${peerB.localUrl}/`, { method: 'OPTIONS' });
    assert.equal(rootOpt.status, 200);
    assert.ok(rootOpt.headers.get('dav')?.includes('1'), 'Root OPTIONS must return DAV header');
    const rootProp = await fetch(`${peerB.localUrl}/`, { method: 'PROPFIND', headers: { Depth: '0' } });
    assert.equal(rootProp.status, 207);
    const davParentProp = await fetch(`${peerB.localUrl}/dav/`, { method: 'PROPFIND', headers: { Depth: '0' } });
    assert.equal(davParentProp.status, 207);

    // Opening /webdav/ in browser HTML mode should show friendly HTML hint instead of raw JSON error
    const browserDavGet = await fetch(`${peerB.localUrl}/webdav/`, { headers: { Accept: 'text/html' } });
    assert.equal(browserDavGet.status, 200);
    assert.ok((await browserDavGet.text()).includes('WebDAV'));

    const davBase = `${peerB.localUrl}/dav/${tokenForB}`;
    const davOpt = await fetch(`${davBase}/`, { method: 'OPTIONS' });
    assert.equal(davOpt.status, 200);
    assert.ok(davOpt.headers.get('dav')?.includes('1'));

    const davProp = await fetch(`${davBase}/`, { method: 'PROPFIND', headers: { Depth: '1' } });
    assert.equal(davProp.status, 207);
    const propXml = await davProp.text();
    assert.ok(propXml.includes('/receive/'));

    const davMkcol = await fetch(`${davBase}/receive/webdav-dir`, { method: 'MKCOL' });
    assert.equal(davMkcol.status, 201);

    const davData = Buffer.from('webdav-lossless-bytes-\x00\xff\xfe');
    const davPut = await fetch(`${davBase}/receive/webdav-dir/test.bin`, { method: 'PUT', body: davData });
    assert.equal(davPut.status, 201);

    // LOCK / UNLOCK / PROPPATCH used by Windows Explorer for editing files
    const davLock = await fetch(`${davBase}/receive/webdav-dir/test.bin`, { method: 'LOCK' });
    assert.equal(davLock.status, 200);
    assert.ok(davLock.headers.get('lock-token')?.includes('opaquelocktoken:'));
    const davUnlock = await fetch(`${davBase}/receive/webdav-dir/test.bin`, { method: 'UNLOCK' });
    assert.equal(davUnlock.status, 204);
    const davPatch = await fetch(`${davBase}/receive/webdav-dir/test.bin`, { method: 'PROPPATCH' });
    assert.equal(davPatch.status, 207);

    const davGet = await fetch(`${davBase}/receive/webdav-dir/test.bin`);
    assert.equal(davGet.status, 200);
    assert.equal(Buffer.compare(Buffer.from(await davGet.arrayBuffer()), davData), 0);

    const davDel = await fetch(`${davBase}/receive/webdav-dir`, { method: 'DELETE' });
    assert.equal(davDel.status, 204);

    // Test CSV offline document preview & PNG thumbnail endpoint
    const csvBuf = Buffer.from('姓名,分数\n张三,98\n李四,95', 'utf8');
    await fetch(`${peerB.localUrl}/api/v1/fs/upload?root=receive&path=${encodeURIComponent('成绩单.csv')}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${tokenForB}`, 'Content-Type': 'application/octet-stream' },
      body: csvBuf,
    });
    const docPrevRes = await fetch(`${peerB.localUrl}/api/v1/fs/preview-doc?root=receive&path=${encodeURIComponent('成绩单.csv')}`, {
      headers: { Authorization: `Bearer ${tokenForB}` },
    });
    assert.equal(docPrevRes.status, 200);
    const docPrev = await docPrevRes.json();
    assert.equal(docPrev.kind, 'xlsx');
    assert.equal(docPrev.sheets[0].rows[1][0], '张三');

    const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    await fetch(`${peerB.localUrl}/api/v1/fs/upload?root=receive&path=${encodeURIComponent('封面测试.png')}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${tokenForB}`, 'Content-Type': 'application/octet-stream' },
      body: tinyPng,
    });
    const thumbRes = await fetch(`${peerB.localUrl}/api/v1/fs/thumb?root=receive&path=${encodeURIComponent('封面测试.png')}`, {
      headers: { Authorization: `Bearer ${tokenForB}` },
    });
    assert.equal(thumbRes.status, 200);
    assert.equal(thumbRes.headers.get('content-type'), 'image/png');

    // Local transfer file stream endpoint on receiver
    const localFileRes = await fetch(`${peerB.localUrl}/api/v1/local/transfer/file?id=${encodeURIComponent(sendData.transferId)}`);
    assert.equal(localFileRes.status, 200);
    assert.equal(Number(localFileRes.headers.get('x-file-size')), originalPayload.length);

    console.log('=== 6. v1.4.0 本机直传推送 (push-to-peer) 与批量拉取 (pull-from-peer) 测试 ===');
    // Create a local single file and a nested folder inside Peer A's receiveDir, then push both to Peer B
    const localDocBytes = Buffer.from('这是测试文档内容-2026届.docx模拟数据', 'utf8');
    const localNestedBytes = crypto.randomBytes(64 * 1024 + 19);
    const localDocPath = path.join(peerA.configStore.state.receiveDir, '2026届测试文档.txt');
    const localSubDir = path.join(peerA.configStore.state.receiveDir, '项目资料夹');
    fs.mkdirSync(localSubDir, { recursive: true });
    fs.writeFileSync(localDocPath, localDocBytes);
    fs.writeFileSync(path.join(localSubDir, '嵌套附件.bin'), localNestedBytes);

    const pushRes = await fetch(`${peerA.localUrl}/api/v1/local/push-to-peer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        rootId: 'receive',
        paths: ['2026届测试文档.txt', '项目资料夹'],
        targetHost: '127.0.0.1',
        targetPort: portB,
        targetToken: tokenForB,
        targetDeviceId: peerB.configStore.state.deviceId,
        targetName: '模拟设备-B',
      }),
    });
    assert.equal(pushRes.status, 200);
    const pushData = await pushRes.json();
    assert.equal(pushData.ok, true);
    assert.equal(pushData.sentCount, 2, 'Should push both single file and nested folder file');
    assert.equal(pushData.failed.length, 0);

    // Verify Peer B received both files byte-for-byte
    const bRecvDoc = path.join(peerB.configStore.state.receiveDir, '2026届测试文档.txt');
    const bRecvNested = path.join(peerB.configStore.state.receiveDir, '项目资料夹', '嵌套附件.bin');
    assert.ok(fs.existsSync(bRecvDoc), 'Pushed single file must exist on Peer B');
    assert.ok(fs.existsSync(bRecvNested), 'Pushed nested folder file must exist on Peer B');
    assert.equal(Buffer.compare(fs.readFileSync(bRecvDoc), localDocBytes), 0);
    assert.equal(Buffer.compare(fs.readFileSync(bRecvNested), localNestedBytes), 0);

    // Verify Peer A recorded sent history with local savedPath (so local reveal works)
    const stAfterPush = await (await fetch(`${peerA.localUrl}/api/v1/local/state`)).json();
    const sentDocRec = stAfterPush.transfers.find((t) => t.direction === 'sent' && t.fileName === '2026届测试文档.txt');
    assert.ok(sentDocRec && sentDocRec.savedPath === localDocPath, 'Sent history must record local savedPath');
    assert.equal(sentDocRec.verified, true);

    // Test batch pull-from-peer: Peer A pulls 成绩单.csv and 封面测试.png from Peer B into Peer A's receiveDir
    const pullRes = await fetch(`${peerA.localUrl}/api/v1/local/pull-from-peer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        rootId: 'receive',
        paths: ['成绩单.csv', '封面测试.png'],
        sourceHost: '127.0.0.1',
        sourcePort: portB,
        sourceToken: tokenForB,
        sourceDeviceId: peerB.configStore.state.deviceId,
        sourceName: '模拟设备-B',
      }),
    });
    assert.equal(pullRes.status, 200);
    const pullData = await pullRes.json();
    assert.equal(pullData.ok, true);
    assert.equal(pullData.receivedCount, 2);
    assert.equal(Buffer.compare(fs.readFileSync(path.join(peerA.configStore.state.receiveDir, '成绩单.csv')), csvBuf), 0);
    assert.equal(Buffer.compare(fs.readFileSync(path.join(peerA.configStore.state.receiveDir, '封面测试.png')), tinyPng), 0);
    console.log('  [PASS] 本机单文件/文件夹直传推送与远程批量无损拉取全部通过');

    // Test device deduplication & forget/prune APIs
    await fetch(`${peerA.localUrl}/api/v1/local/trusted/save`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'old-vivo-uuid', deviceName: 'vivo V2307A', platform: 'android', host: '192.168.0.10', port: 52384, token: 'tok-old' }),
    });
    await fetch(`${peerA.localUrl}/api/v1/local/trusted/save`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'new-vivo-uuid', deviceName: 'vivo V2307A', platform: 'android', host: '192.168.0.10', port: 52384, token: 'tok-new' }),
    });
    const stAfterDedup = await (await fetch(`${peerA.localUrl}/api/v1/local/state`)).json();
    const vivoEntries = stAfterDedup.trustedPeers.filter((p) => p.deviceName === 'vivo V2307A');
    assert.equal(vivoEntries.length, 1, 'Duplicate deviceName + platform must be auto-merged to 1 entry');
    assert.equal(vivoEntries[0].deviceId, 'new-vivo-uuid');

    // Forget device API
    await fetch(`${peerA.localUrl}/api/v1/local/peers/forget`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'new-vivo-uuid', alsoRevokeClient: true }),
    });
    const stAfterForget = await (await fetch(`${peerA.localUrl}/api/v1/local/state`)).json();
    assert.equal(stAfterForget.trustedPeers.filter((p) => p.deviceName === 'vivo V2307A').length, 0);

    console.log('=== 7. v1.5.0 传输助手多对话框、独立文件夹、跨端实时同步与彻底删除测试 ===');
    // 7.1 Default dialog created with independent folder & transcript
    const initChatsA = await (await fetch(`${peerA.localUrl}/api/v1/local/chats`)).json();
    assert.equal(initChatsA.ok, true);
    assert.equal(initChatsA.dialogs.length, 1);
    assert.equal(initChatsA.dialogs[0].name, '文件传输助手');
    assert.ok(fs.existsSync(initChatsA.dialogs[0].folderPath), 'Default dialog independent folder must exist');
    assert.ok(fs.existsSync(path.join(initChatsA.dialogs[0].folderPath, '聊天记录.txt')));

    // 7.2 Create two custom-named dialogs with independent folders
    const createChat1 = await (
      await fetch(`${peerA.localUrl}/api/v1/local/chats/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: '工作项目资料' }),
      })
    ).json();
    assert.equal(createChat1.ok, true);
    const chatWork = createChat1.dialog;
    assert.ok(fs.existsSync(chatWork.folderPath));
    assert.notEqual(chatWork.folderPath, initChatsA.dialogs[0].folderPath);

    const createChat2 = await (
      await fetch(`${peerA.localUrl}/api/v1/local/chats/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: '临时剪贴板中转' }),
      })
    ).json();
    const chatTemp = createChat2.dialog;
    assert.ok(fs.existsSync(chatTemp.folderPath));

    // 7.3 Send text message from Peer A -> synced live to Peer B (auto-creates matching dialog & folder on Peer B)
    const sendTextRes = await (
      await fetch(`${peerA.localUrl}/api/v1/local/chats/send-text`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chatId: chatWork.id,
          text: '你好轻传，请查收今日资料 https://github.com/hlp02140/AirLink',
          targetPeer: {
            deviceId: peerB.configStore.state.deviceId,
            deviceName: '模拟设备-B',
            host: '127.0.0.1',
            port: portB,
            token: tokenForB,
          },
        }),
      })
    ).json();
    assert.equal(sendTextRes.ok, true);
    assert.equal(sendTextRes.synced, true, 'Chat text should sync to paired Peer B');
    assert.ok(fs.readFileSync(path.join(chatWork.folderPath, '聊天记录.txt'), 'utf8').includes('请查收今日资料'));

    // Verify Peer B auto-created matching dialog & independent folder with the received text
    const chatsB = await (await fetch(`${peerB.localUrl}/api/v1/local/chats`)).json();
    const workOnB = chatsB.dialogs.find((d) => d.id === chatWork.id || d.name === '工作项目资料');
    assert.ok(workOnB, 'Peer B must auto-create matching dialog on incoming text');
    assert.ok(fs.existsSync(path.join(workOnB.folderPath, '聊天记录.txt')));
    assert.ok(fs.readFileSync(path.join(workOnB.folderPath, '聊天记录.txt'), 'utf8').includes('请查收今日资料'));

    // 7.4 Send lossless binary file (.apk / .zip) in chat -> verified SHA-256 on both Peer A & Peer B folders
    const chatApkBytes = crypto.randomBytes(128 * 1024 + 77);
    const chatApkSha = nodeSha256(chatApkBytes);
    const chatFileQs = new URLSearchParams({
      chatId: chatWork.id,
      name: '测试安装包_v1.5.apk',
      sha256: chatApkSha,
      targetHost: '127.0.0.1',
      targetPort: String(portB),
      targetToken: tokenForB,
      targetDeviceId: peerB.configStore.state.deviceId,
      targetName: '模拟设备-B',
    });
    const sendChatFileRes = await (
      await fetch(`${peerA.localUrl}/api/v1/local/chats/send-file?${chatFileQs.toString()}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: chatApkBytes,
      })
    ).json();
    assert.equal(sendChatFileRes.ok, true);
    assert.equal(sendChatFileRes.synced, true);
    assert.equal(sendChatFileRes.message.sha256, chatApkSha);
    assert.equal(Buffer.compare(fs.readFileSync(path.join(chatWork.folderPath, '测试安装包_v1.5.apk')), chatApkBytes), 0);
    assert.equal(Buffer.compare(fs.readFileSync(path.join(workOnB.folderPath, '测试安装包_v1.5.apk')), chatApkBytes), 0);

    // 7.5 Rename dialog -> folder on disk renamed cleanly and file still streams cleanly
    const oldWorkDir = chatWork.folderPath;
    const renamedRes = await (
      await fetch(`${peerA.localUrl}/api/v1/local/chats/rename`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chatId: chatWork.id, name: '2026项目归档' }),
      })
    ).json();
    assert.equal(renamedRes.ok, true);
    const newWorkDir = renamedRes.dialog.folderPath;
    assert.ok(!fs.existsSync(oldWorkDir), 'Old folder should be renamed away');
    assert.ok(fs.existsSync(path.join(newWorkDir, '测试安装包_v1.5.apk')), 'File must live inside renamed folder');
    const chatFileGet = await fetch(
      `${peerA.localUrl}/api/v1/local/chats/file?chatId=${encodeURIComponent(chatWork.id)}&fileName=${encodeURIComponent('测试安装包_v1.5.apk')}`
    );
    assert.equal(chatFileGet.status, 200);
    assert.equal(Buffer.compare(Buffer.from(await chatFileGet.arrayBuffer()), chatApkBytes), 0);

    // 7.6 Delete single file message -> removes file from disk too
    const delMsgRes = await fetch(`${peerA.localUrl}/api/v1/local/chats/delete-message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chatId: chatWork.id, messageId: sendChatFileRes.message.id }),
    });
    assert.equal(delMsgRes.status, 200);
    assert.ok(!fs.existsSync(path.join(newWorkDir, '测试安装包_v1.5.apk')), 'Deleted file message must delete file on disk');

    // 7.7 Batch hard-delete dialogs -> wipes BOTH independent folders and all contents completely
    const batchDelChats = await (
      await fetch(`${peerA.localUrl}/api/v1/local/chats/delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chatIds: [chatWork.id, chatTemp.id] }),
      })
    ).json();
    assert.equal(batchDelChats.ok, true);
    assert.equal(batchDelChats.deletedCount, 2);
    assert.ok(!fs.existsSync(newWorkDir), 'Hard-deleted dialog folder 1 must be completely removed');
    assert.ok(!fs.existsSync(chatTemp.folderPath), 'Hard-deleted dialog folder 2 must be completely removed');

    // 7.8 Native OS clipboard inspect endpoint succeeds without error
    const clipInspect = await fetch(`${peerA.localUrl}/api/v1/local/clipboard/inspect`);
    assert.equal(clipInspect.status, 200);
    const clipData = await clipInspect.json();
    assert.equal(clipData.ok, true);
    assert.ok(['empty', 'text', 'files', 'image', 'audio'].includes(clipData.kind));
    console.log('  [PASS] 传输助手独立文件夹、文字/文件跨端无损同步、重命名、批量彻底删除与剪贴板接口全部通过');

    console.log('=== 8. v1.6.0 传输记录逐条删除、批量选择性删除与应用/分享兼容接口测试 ===');
    // Peer B currently has multiple received records (无损原图.raw, 无损原图 (1).raw, 2026届测试文档.txt, etc.)
    const stB0 = await (await fetch(`${peerB.localUrl}/api/v1/local/state`)).json();
    const recvB = stB0.transfers.filter((t) => t.direction === 'received');
    assert.ok(recvB.length >= 3, 'Peer B should have at least 3 received transfer records');

    // 8.1 Delete a single transfer record WITHOUT deleting local file
    const firstRec = recvB[0];
    assert.ok(firstRec.savedPath && fs.existsSync(firstRec.savedPath));
    const singleDel = await (
      await fetch(`${peerB.localUrl}/api/v1/local/transfer/delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: [firstRec.id], deleteLocalFiles: false }),
      })
    ).json();
    assert.equal(singleDel.ok, true);
    assert.equal(singleDel.deletedCount, 1);
    assert.equal(singleDel.deletedFilesCount, 0);
    assert.ok(fs.existsSync(firstRec.savedPath), 'Local file must remain when deleteLocalFiles is false');

    // 8.2 Batch selective delete 2 records WITH deleteLocalFiles: true while preserving remaining records
    const batchTargets = [recvB[1], recvB[2]];
    const untouchedRec = recvB[3] || null;
    const batchDel = await (
      await fetch(`${peerB.localUrl}/api/v1/local/transfer/delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: batchTargets.map((r) => r.id), deleteLocalFiles: true }),
      })
    ).json();
    assert.equal(batchDel.ok, true);
    assert.equal(batchDel.deletedCount, 2);
    assert.equal(batchDel.deletedFilesCount, 2);
    assert.ok(!fs.existsSync(batchTargets[0].savedPath), 'Selected local file 1 must be deleted');
    assert.ok(!fs.existsSync(batchTargets[1].savedPath), 'Selected local file 2 must be deleted');

    const stB1 = await (await fetch(`${peerB.localUrl}/api/v1/local/state`)).json();
    assert.equal(stB1.transfers.some((t) => t.id === firstRec.id || t.id === batchTargets[0].id || t.id === batchTargets[1].id), false);
    if (untouchedRec) {
      assert.equal(stB1.transfers.some((t) => t.id === untouchedRec.id), true, 'Unselected transfer records must remain');
    }

    // 8.3 Windows local apps/list & share/pending compatibility endpoints return clean 200 JSON
    const winAppsRes = await (await fetch(`${peerA.localUrl}/api/v1/local/apps/list`)).json();
    assert.equal(winAppsRes.ok, true);
    assert.equal(winAppsRes.supported, false);
    const winShareRes = await (await fetch(`${peerA.localUrl}/api/v1/local/share/pending`)).json();
    assert.equal(winShareRes.ok, true);
    assert.equal(winShareRes.pending, null);
    console.log('  [PASS] 传输记录逐条删除、批量选择性删记录/删文件与应用/分享接口全部通过');

    console.log('=== 9. v1.7.0 重复文件精准记录与传输记录双端同步删除开关测试 ===');
    // Save Peer B in Peer A's trustedPeers so Peer A's sync-delete knows how to reach Peer B
    await fetch(`${peerA.localUrl}/api/v1/local/trusted/save`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: peerB.configStore.state.deviceId,
        deviceName: '模拟设备-B',
        platform: 'windows',
        host: '127.0.0.1',
        port: portB,
        token: tokenForB,
      }),
    });

    // Push the exact same local file TWICE -> Peer B deduplicates second copy to 重复文件测试 (1).txt
    const dupSrcPath = path.join(peerA.configStore.state.receiveDir, '重复文件测试.txt');
    fs.writeFileSync(dupSrcPath, 'same-file-sent-twice-content', 'utf8');
    const pushBody = JSON.stringify({
      rootId: 'receive',
      paths: ['重复文件测试.txt'],
      targetHost: '127.0.0.1',
      targetPort: portB,
      targetToken: tokenForB,
      targetDeviceId: peerB.configStore.state.deviceId,
      targetName: '模拟设备-B',
    });
    const dupPush1 = await (await fetch(`${peerA.localUrl}/api/v1/local/push-to-peer`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: pushBody })).json();
    const dupPush2 = await (await fetch(`${peerA.localUrl}/api/v1/local/push-to-peer`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: pushBody })).json();
    assert.equal(dupPush1.sentCount, 1);
    assert.equal(dupPush2.sentCount, 1);

    const stA9 = await (await fetch(`${peerA.localUrl}/api/v1/local/state`)).json();
    const sentDup1 = stA9.transfers.find((t) => t.direction === 'sent' && t.fileName === '重复文件测试.txt');
    const sentDup2 = stA9.transfers.find((t) => t.direction === 'sent' && t.fileName === '重复文件测试 (1).txt');
    assert.ok(sentDup1 && sentDup1.syncKey, 'First duplicate sent record must carry syncKey');
    assert.ok(sentDup2 && sentDup2.syncKey && sentDup2.relPath === '重复文件测试 (1).txt', 'Second duplicate sent record must store deduplicated filename & relPath');

    // 9.1 With syncDeleteTransfers=false (default), deleting sentDup1 on Peer A must NOT delete it on Peer B
    assert.equal(stA9.self.syncDeleteTransfers, false);
    const delLocalOnly = await (
      await fetch(`${peerA.localUrl}/api/v1/local/transfer/delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: [sentDup1.id], deleteLocalFiles: false, syncToPeers: false }),
      })
    ).json();
    assert.equal(delLocalOnly.deletedCount, 1);
    assert.equal(delLocalOnly.syncedPeers, 0);
    const stB9a = await (await fetch(`${peerB.localUrl}/api/v1/local/state`)).json();
    assert.ok(stB9a.transfers.some((t) => t.syncKey === sentDup1.syncKey), 'Peer B record must stay intact when sync delete is OFF');

    // 9.2 Enable syncDeleteTransfers=true via settings, then delete sentDup2 on Peer A -> Peer B matching record auto-deleted, file preserved!
    const setSyncRes = await (
      await fetch(`${peerA.localUrl}/api/v1/local/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ syncDeleteTransfers: true }),
      })
    ).json();
    assert.equal(setSyncRes.self.syncDeleteTransfers, true);

    const delSynced = await (
      await fetch(`${peerA.localUrl}/api/v1/local/transfer/delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: [sentDup2.id], deleteLocalFiles: false }),
      })
    ).json();
    assert.equal(delSynced.deletedCount, 1);
    assert.equal(delSynced.syncedPeers, 1, 'Deleting with syncDeleteTransfers=true must notify Peer B');

    const stB9b = await (await fetch(`${peerB.localUrl}/api/v1/local/state`)).json();
    assert.equal(stB9b.transfers.some((t) => t.syncKey === sentDup2.syncKey), false, 'Peer B matching duplicate record must be sync-deleted');
    assert.equal(stB9b.transfers.some((t) => t.syncKey === sentDup1.syncKey), true, 'Peer B other duplicate record must NOT be deleted');
    assert.ok(fs.existsSync(path.join(peerB.configStore.state.receiveDir, '重复文件测试 (1).txt')), 'Sync-delete must NEVER delete remote device disk file');
    console.log('  [PASS] 重复文件精准记录与传输记录双端同步删除（开/关）全部通过');

    // Verify mutual hard-delete unpair endpoint wipes credentials on target peer
    const unpairPeerRes = await fetch(`${peerB.localUrl}/api/v1/pair/unpair`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenForB}` },
    });
    assert.equal(unpairPeerRes.status, 200);
    const afterUnpair = await fetch(`${peerB.localUrl}/api/v1/fs/roots`, {
      headers: { Authorization: `Bearer ${tokenForB}` },
    });
    assert.equal(afterUnpair.status, 401, 'Token must be rejected immediately after mutual unpair');

    // Verify favicon & manifest are served properly
    const favRes = await fetch(`${peerA.localUrl}/favicon.ico`);
    assert.equal(favRes.status, 200);
    const manRes = await fetch(`${peerA.localUrl}/manifest.json`);
    assert.equal(manRes.status, 200);

    // Revoke client token on Peer B -> must immediately lose access
    await fetch(`${peerB.localUrl}/api/v1/local/clients/update`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: peerA.configStore.state.deviceId, revoke: true }),
    });
    const afterRevoke = await fetch(`${peerB.localUrl}/api/v1/fs/roots`, {
      headers: { Authorization: `Bearer ${tokenForB}` },
    });
    assert.equal(afterRevoke.status, 401, 'Revoked token must immediately fail');
    console.log('  [PASS] WebDAV Class-2、离线文档预览、缩略图封面与令牌实时撤销全部通过');

    console.log('\n全部端到端测试通过 (9/9) ✓');
  } finally {
    await peerA.close();
    await peerB.close();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error('\n测试失败:', err);
  process.exit(1);
});
