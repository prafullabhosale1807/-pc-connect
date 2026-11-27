const $ = (id) => document.getElementById(id);
const CHUNK_SIZE = 64 * 1024;
const HIGH_WATER = 4 * 1024 * 1024;
const LOW_WATER = 1024 * 1024;
const MAX_MANIFEST_BYTES = 24 * 1024 * 1024;

let pc = null;
let channel = null;
let receiveHandle = null;
let sendHandle = null;
let receivingRoot = null;
let currentWritable = null;
let currentFileBytes = 0;
let currentFileExpected = 0;
let transferTotal = 0;
let transferredBytes = 0;
let lastSpeedAt = 0;
let lastSpeedBytes = 0;
let senderBusy = false;
let receiverBusy = false;
let transferActive = false;
let transferPaused = false;
let pauseRequestPending = false;
let pauseWaiters = [];
let messageQueue = Promise.resolve();

function setActivity(message) { $("activity").textContent = message; }
function setConnection(message) { $("connectionState").textContent = message; }
function updateDocumentTitle() {
  if (!transferActive) {
    document.title = "PC Connect — Direct Folder Transfer";
    return;
  }
  const pct = transferTotal ? Math.min(100, Math.floor(transferredBytes * 100 / transferTotal)) : 0;
  document.title = `${transferPaused ? "Paused" : "Transferring"} ${pct}% — PC Connect`;
}
function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let n = bytes, i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i === 0 ? 0 : 2)} ${units[i]}`;
}
function updateProgress() {
  const pct = transferTotal ? Math.min(100, Math.floor(transferredBytes * 100 / transferTotal)) : 0;
  $("progressFill").style.width = `${pct}%`;
  $("progressPercent").textContent = `${pct}%`;
  $("transferred").textContent = formatBytes(transferredBytes);
  $("totalSize").textContent = formatBytes(transferTotal);
  const now = performance.now();
  if (now - lastSpeedAt >= 1000) {
    const speed = (transferredBytes - lastSpeedBytes) / ((now - lastSpeedAt) / 1000);
    $("speed").textContent = formatBytes(speed) + "/s";
    lastSpeedAt = now;
    lastSpeedBytes = transferredBytes;
  }
  updateDocumentTitle();
}
function setButtonsConnected(connected) {
  $("chooseSend").disabled = !connected || senderBusy;
  $("sendFolder").disabled = !connected || !sendHandle || senderBusy;
  updateTransferControls();
}
function updateTransferControls() {
  const canControl = transferActive && channel && channel.readyState === "open";
  const button = $("pauseTransfer");
  button.disabled = !canControl || pauseRequestPending;
  button.textContent = transferPaused ? "Resume transfer" : "Pause transfer";
  if (!transferActive) {
    $("transferRunState").textContent = "Pause and resume controls become available during a transfer.";
  } else if (pauseRequestPending) {
    $("transferRunState").textContent = "Waiting for the other laptop to confirm...";
  } else if (transferPaused) {
    $("transferRunState").textContent = "Transfer paused on both laptops.";
  } else {
    $("transferRunState").textContent = document.hidden
      ? "Transfer is running in the background. Keep this tab open and the laptop awake."
      : "Transfer is running. You can switch to another tab.";
  }
  updateBackgroundInfo();
  updateDocumentTitle();
}
function updateBackgroundInfo() {
  const info = $("backgroundInfo");
  if (!info) return;
  info.textContent = document.hidden && transferActive
    ? "Background mode: PC Connect is still open in another tab. Keep the browser running and prevent Windows from sleeping."
    : "You can switch tabs while transferring. Do not close this tab or let the laptop sleep; browser transfers cannot continue after shutdown or tab closure.";
}
function setPausedState(paused, announce = false) {
  transferPaused = Boolean(paused);
  if (!transferPaused) {
    const waiters = pauseWaiters;
    pauseWaiters = [];
    waiters.forEach(resolve => resolve());
  }
  pauseRequestPending = false;
  updateTransferControls();
  if (announce && channel && channel.readyState === "open") {
    sendControl({ type: "transfer-state", paused: transferPaused });
  }
}
async function waitIfPaused() {
  while (transferPaused) {
    await new Promise(resolve => pauseWaiters.push(resolve));
    if (!channel || channel.readyState !== "open") throw new Error("Connection closed while paused.");
  }
}
function toggleTransferPause() {
  if (!transferActive || !channel || channel.readyState !== "open") return;
  const desired = !transferPaused;
  if (senderBusy) {
    setPausedState(desired, true);
    setActivity(desired ? "Transfer paused. Click Resume transfer to continue." : "Transfer resumed.");
    return;
  }
  if (receiverBusy) {
    pauseRequestPending = true;
    updateTransferControls();
    setActivity(desired ? "Pause requested from the sending laptop..." : "Resume requested from the sending laptop...");
    try {
      sendControl({ type: "pause-request", paused: desired });
    } catch (err) {
      pauseRequestPending = false;
      updateTransferControls();
      setActivity("Could not send pause request: " + err.message);
    }
  }
}
function waitForIceGathering(peer) {
  if (peer.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    const timeout = setTimeout(resolve, 15000);
    peer.addEventListener("icegatheringstatechange", () => {
      if (peer.iceGatheringState === "complete") {
        clearTimeout(timeout);
        resolve();
      }
    });
  });
}
function createPeer() {
  if (pc) pc.close();
  pc = new RTCPeerConnection({ iceServers: [] }); // Host candidates only: no STUN/TURN servers.
  pc.onconnectionstatechange = () => {
    setConnection(pc.connectionState);
    if (pc.connectionState === "connected") setActivity("Peer connection established. Ready for transfer.");
    if (["failed", "disconnected", "closed"].includes(pc.connectionState)) {
      setActivity("Connection is not active. Check hotspot, firewall and both browsers.");
    }
  };
  pc.ondatachannel = (event) => attachChannel(event.channel);
  return pc;
}
function attachChannel(ch) {
  channel = ch;
  channel.binaryType = "arraybuffer";
  channel.bufferedAmountLowThreshold = LOW_WATER;
  channel.onopen = () => {
    setConnection("Connected");
    setActivity("Secure WebRTC data channel is open.");
    setButtonsConnected(true);
  };
  channel.onclose = () => {
    setConnection("Disconnected");
    setActivity("Data channel closed.");
    setButtonsConnected(false);
  };
  channel.onerror = () => setActivity("Data channel error.");
  channel.onmessage = (event) => {
    messageQueue = messageQueue.then(() => handleIncoming(event.data)).catch((err) => {
      console.error(err);
      setActivity("Receive error: " + err.message);
      sendControl({ type: "error", message: err.message });
    });
  };
}
function sendControl(message) {
  if (!channel || channel.readyState !== "open") throw new Error("Not connected.");
  channel.send(JSON.stringify(message));
}
async function waitForBuffer() {
  if (!channel || channel.readyState !== "open") throw new Error("Connection closed.");
  if (channel.bufferedAmount < HIGH_WATER) return;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for transfer buffer.")), 60000);
    channel.addEventListener("bufferedamountlow", () => {
      clearTimeout(timer); resolve();
    }, { once: true });
    if (channel.bufferedAmount < HIGH_WATER) {
      clearTimeout(timer); resolve();
    }
  });
}
async function handleIncoming(data) {
  if (typeof data !== "string") {
    if (!currentWritable) throw new Error("Received file data without an active file.");
    await currentWritable.write(data);
    currentFileBytes += data.byteLength;
    transferredBytes += data.byteLength;
    updateProgress();
    return;
  }
  const msg = JSON.parse(data);
  if (msg.type === "pause-request") {
    if (senderBusy) {
      setPausedState(Boolean(msg.paused), true);
      setActivity(transferPaused ? "Transfer paused by the receiving laptop." : "Transfer resumed by the receiving laptop.");
    } else {
      sendControl({ type: "transfer-state", paused: false });
    }
    return;
  }
  if (msg.type === "transfer-state") {
    setPausedState(Boolean(msg.paused), false);
    setActivity(transferPaused ? "Transfer paused on both laptops." : "Transfer resumed.");
    return;
  }
  if (msg.type === "manifest") {
    if (!receiveHandle) throw new Error("Choose a receive destination before accepting a transfer.");
    if (!Array.isArray(msg.entries) || msg.entries.length > 150000) throw new Error("Folder has too many items.");
    transferTotal = Number(msg.totalBytes) || 0;
    transferredBytes = 0;
    receiverBusy = true;
    transferActive = true;
    setPausedState(false, false);
    updateTransferControls();
    receivingRoot = await receiveHandle.getDirectoryHandle(cleanName(msg.folder), { create: true });
    $("totalSize").textContent = formatBytes(transferTotal);
    updateProgress();
    sendControl({ type: "manifest-accepted" });
    setActivity(`Receiving folder "${msg.folder}" (${formatBytes(transferTotal)}).`);
    return;
  }
  if (msg.type === "directory") {
    await ensureDirectory(msg.path);
    return;
  }
  if (msg.type === "file-start") {
    const filePath = safeParts(msg.path);
    const parent = await ensureDirectory(filePath.slice(0, -1));
    const fileHandle = await parent.getFileHandle(filePath[filePath.length - 1], { create: true });
    currentWritable = await fileHandle.createWritable();
    currentFileBytes = 0;
    currentFileExpected = Number(msg.size);
    setActivity(`Receiving ${msg.path}`);
    return;
  }
  if (msg.type === "file-end") {
    if (!currentWritable) throw new Error("No file is open.");
    await currentWritable.close();
    currentWritable = null;
    if (currentFileBytes !== currentFileExpected) throw new Error(`Size mismatch for ${msg.path}`);
    sendControl({ type: "file-accepted", path: msg.path });
    return;
  }
  if (msg.type === "transfer-complete") {
    $("progressFill").style.width = "100%";
    $("progressPercent").textContent = "100%";
    setActivity("Folder transfer completed. Your files are saved in the selected destination.");
    sendControl({ type: "complete-ack" });
    receiverBusy = false;
    transferActive = false;
    setPausedState(false, false);
    updateTransferControls();
    return;
  }
  if (msg.type === "error") throw new Error(msg.message || "Sender reported an error.");
}
function cleanName(name) {
  const value = String(name || "").replace(/[<>:"/\\|?*\x00-\x1F]/g, "_").replace(/[. ]+$/g, "").trim();
  if (!value || value === "." || value === "..") throw new Error("Invalid folder name.");
  return value.slice(0, 150);
}
function safeParts(path) {
  const parts = String(path).split("/");
  if (!parts.length || parts.some(p => !p || p === "." || p === ".." || p.includes("\\") || p.includes(":"))) {
    throw new Error("Unsafe path received.");
  }
  return parts.map(cleanName);
}
async function ensureDirectory(parts) {
  let current = receivingRoot;
  for (const part of parts) current = await current.getDirectoryHandle(cleanName(part), { create: true });
  return current;
}
async function chooseReceiveFolder() {
  if (!("showDirectoryPicker" in window)) {
    alert("Folder saving requires a recent version of Chrome or Microsoft Edge on Windows.");
    return;
  }
  receiveHandle = await window.showDirectoryPicker({ mode: "readwrite" });
  $("receiveFolderName").textContent = `Destination: ${receiveHandle.name}`;
  setActivity("Receive destination selected.");
}
async function chooseSendFolder() {
  if (!("showDirectoryPicker" in window)) {
    alert("Folder selection requires a recent version of Chrome or Microsoft Edge.");
    return;
  }
  sendHandle = await window.showDirectoryPicker({ mode: "read" });
  $("sendFolderName").textContent = `Selected: ${sendHandle.name}`;
  $("sendFolder").disabled = !(channel && channel.readyState === "open");
}
async function createOffer() {
  try {
    if (!receiveHandle) throw new Error("Choose a destination folder first.");
    createPeer();
    const dc = pc.createDataChannel("pc-connect-files", { ordered: true });
    attachChannel(dc);
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    setActivity("Gathering local connection details...");
    await waitForIceGathering(pc);
    $("offerOutput").value = JSON.stringify(pc.localDescription);
    $("copyOffer").disabled = false;
    $("applyAnswer").disabled = false;
    setActivity("Offer ready. Copy it to the sender laptop.");
  } catch (err) { alert(err.message); }
}
async function applyAnswer() {
  try {
    if (!pc) throw new Error("Create an offer first.");
    const answer = JSON.parse($("answerInput").value.trim());
    await pc.setRemoteDescription(answer);
    setActivity("Answer applied. Connecting...");
  } catch (err) { alert("Could not apply answer: " + err.message); }
}
async function createAnswer() {
  try {
    const offer = JSON.parse($("offerInput").value.trim());
    createPeer();
    await pc.setRemoteDescription(offer);
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    setActivity("Gathering local connection details...");
    await waitForIceGathering(pc);
    $("answerOutput").value = JSON.stringify(pc.localDescription);
    $("copyAnswer").disabled = false;
    setActivity("Answer ready. Copy it back to the receiver laptop.");
  } catch (err) { alert("Could not create answer: " + err.message); }
}
async function copyText(id) {
  const text = $(id).value;
  if (!text) return;
  try { await navigator.clipboard.writeText(text); setActivity("Copied connection code."); }
  catch { $(id).select(); document.execCommand("copy"); }
}
async function collectEntries(rootHandle) {
  const entries = [];
  let totalBytes = 0;
  async function walk(dir, prefix = "") {
    for await (const [name, handle] of dir.entries()) {
      const path = prefix ? `${prefix}/${name}` : name;
      if (handle.kind === "directory") {
        entries.push({ type: "directory", path });
        await walk(handle, path);
      } else {
        const file = await handle.getFile();
        entries.push({ type: "file", path, size: file.size, handle });
        totalBytes += file.size;
      }
      if (entries.length > 150000) throw new Error("Folder has more than 150,000 items.");
    }
  }
  await walk(rootHandle);
  return { entries, totalBytes };
}
async function sendFolderNow() {
  if (!sendHandle || !channel || channel.readyState !== "open") return;
  if (senderBusy) return;
  senderBusy = true;
  transferActive = false;
  setPausedState(false, false);
  $("sendFolder").disabled = true;
  updateTransferControls();
  try {
    setActivity("Scanning folder. Large folders may take a little while...");
    const { entries, totalBytes } = await collectEntries(sendHandle);
    const manifest = {
      type: "manifest",
      folder: sendHandle.name,
      totalBytes,
      entries: entries.map(e => e.type === "file"
        ? { type: e.type, path: e.path, size: e.size }
        : { type: e.type, path: e.path })
    };
    const manifestText = JSON.stringify(manifest);
    if (new Blob([manifestText]).size > MAX_MANIFEST_BYTES) {
      throw new Error("Folder listing is too large for this prototype. Try a folder with fewer files.");
    }
    transferTotal = totalBytes;
    transferredBytes = 0;
    lastSpeedAt = performance.now();
    lastSpeedBytes = 0;
    updateProgress();
    const manifestAck = waitForControl("manifest-accepted", 120000);
    sendControl(manifest);
    setActivity("Waiting for receiver to prepare the destination...");
    await manifestAck;
    transferActive = true;
    updateTransferControls();
    for (const entry of entries) {
      await waitIfPaused();
      if (entry.type === "directory") {
        sendControl({ type: "directory", path: entry.path });
        continue;
      }
      sendControl({ type: "file-start", path: entry.path, size: entry.size });
      const file = await entry.handle.getFile();
      const reader = file.stream().getReader();
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        for (let offset = 0; offset < value.byteLength; offset += CHUNK_SIZE) {
          await waitIfPaused();
          await waitForBuffer();
          const chunk = value.subarray(offset, Math.min(offset + CHUNK_SIZE, value.byteLength));
          channel.send(chunk);
          transferredBytes += chunk.byteLength;
          updateProgress();
        }
      }
      const fileAck = waitForControl("file-accepted", 120000);
      sendControl({ type: "file-end", path: entry.path });
      await fileAck;
    }
    const completionAck = waitForControl("complete-ack", 30000);
    sendControl({ type: "transfer-complete" });
    await completionAck;
    transferActive = false;
    setPausedState(false, false);
    updateTransferControls();
    setActivity("Transfer completed successfully.");
  } catch (err) {
    console.error(err);
    setActivity("Transfer stopped: " + err.message);
    try { sendControl({ type: "error", message: err.message }); } catch {}
    alert("Transfer stopped: " + err.message);
  } finally {
    senderBusy = false;
    transferActive = false;
    setPausedState(false, false);
    setButtonsConnected(channel && channel.readyState === "open");
  }
}
const controlWaiters = [];
function waitForControl(type, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const index = controlWaiters.indexOf(waiter);
      if (index >= 0) controlWaiters.splice(index, 1);
      reject(new Error(`Timed out waiting for receiver (${type}).`));
    }, timeoutMs);
    const waiter = { type, resolve: (msg) => { clearTimeout(timer); resolve(msg); }, reject };
    controlWaiters.push(waiter);
  });
}
const originalHandleIncoming = handleIncoming;
handleIncoming = async function(data) {
  if (typeof data === "string") {
    let msg;
    try { msg = JSON.parse(data); } catch {}
    if (msg) {
      const index = controlWaiters.findIndex(w => w.type === msg.type);
      if (index >= 0) {
        const waiter = controlWaiters.splice(index, 1)[0];
        waiter.resolve(msg);
        return;
      }
    }
  }
  return originalHandleIncoming(data);
};
function resetConnection() {
  if (pc) pc.close();
  pc = null; channel = null; receivingRoot = null; currentWritable = null;
  sendHandle = null; senderBusy = false; receiverBusy = false;
  transferActive = false; transferPaused = false; pauseRequestPending = false;
  pauseWaiters.forEach(resolve => resolve()); pauseWaiters = [];
  $("sendFolderName").textContent = "No folder selected";
  $("offerOutput").value = ""; $("answerInput").value = "";
  $("offerInput").value = ""; $("answerOutput").value = "";
  $("copyOffer").disabled = true; $("copyAnswer").disabled = true;
  $("applyAnswer").disabled = true; $("chooseSend").disabled = true; $("sendFolder").disabled = true;
  $("progressFill").style.width = "0%"; $("progressPercent").textContent = "0%";
  $("transferred").textContent = "0 B"; $("totalSize").textContent = "—"; $("speed").textContent = "—";
  setConnection("Not connected"); setActivity("Connection reset. Start again.");
  updateTransferControls();
}
$("chooseReceive").addEventListener("click", () => chooseReceiveFolder().catch(e => alert(e.message)));
$("createOffer").addEventListener("click", createOffer);
$("applyAnswer").addEventListener("click", applyAnswer);
$("createAnswer").addEventListener("click", createAnswer);
$("copyOffer").addEventListener("click", () => copyText("offerOutput"));
$("copyAnswer").addEventListener("click", () => copyText("answerOutput"));
$("chooseSend").addEventListener("click", () => chooseSendFolder().catch(e => alert(e.message)));
$("sendFolder").addEventListener("click", sendFolderNow);
$("pauseTransfer").addEventListener("click", toggleTransferPause);
$("resetConnection").addEventListener("click", resetConnection);
document.addEventListener("visibilitychange", updateTransferControls);
window.addEventListener("beforeunload", (event) => {
  if (transferActive) {
    event.preventDefault();
    event.returnValue = "A PC Connect transfer is still active.";
  }
});
updateTransferControls();

if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
  window.addEventListener("load", () => navigator.serviceWorker.register("./service-worker.js").catch(console.warn));
}
