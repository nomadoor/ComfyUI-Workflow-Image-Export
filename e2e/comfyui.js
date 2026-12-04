import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function isUp(url) {
  try {
    return (await fetch(`${url}/system_stats`)).ok;
  } catch (_) {
    return false;
  }
}

// The run folder is removed afterwards, so failures carry the end of the ComfyUI log.
function logTail(logFile) {
  return fs.readFileSync(logFile, "utf8").split("\n").slice(-30).join("\n");
}

async function waitUntilUp(url, child, logFile, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`ComfyUI exited with code ${child.exitCode} before it was ready:\n${logTail(logFile)}`);
    }
    if (await isUp(url)) return;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`ComfyUI did not answer at ${url} within ${timeoutMs / 1000}s:\n${logTail(logFile)}`);
}

// Solid-colour media for the media cases. The colours are what the cases look for in the export.
function writeMediaFixtures(inputDir) {
  const ffmpeg = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" });
  if (ffmpeg.status !== 0) return { video: null };
  const video = "cwie_e2e_green.mp4";
  const result = spawnSync("ffmpeg", [
    "-y", "-loglevel", "error",
    "-f", "lavfi", "-i", "color=c=0x00ff00:s=320x240:d=2:r=8",
    "-pix_fmt", "yuv420p", path.join(inputDir, video),
  ]);
  if (result.status !== 0) throw new Error(`ffmpeg could not make the test video: ${result.stderr}`);
  return { video };
}

function writeImageFixture(inputDir) {
  // 256x256 solid red PNG, built by hand so no image library is needed.
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(256 * 3).fill(Buffer.from([255, 0, 0]))]);
  const pixels = zlib.deflateSync(Buffer.concat(Array(256).fill(row)));
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(256, 0);
  ihdr.writeUInt32BE(256, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", pixels),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  const image = "cwie_e2e_red.png";
  fs.writeFileSync(path.join(inputDir, image), png);
  return image;
}

// ComfyUI serves the extension under the name of its custom_nodes entry, which
// can be a clone under any folder name or a symlink.
function findExtensionUrl(comfyDir) {
  const nodesDir = path.join(comfyDir, "custom_nodes");
  const real = (p) => {
    try {
      return fs.realpathSync(p);
    } catch (_) {
      return null; // a broken symlink in custom_nodes
    }
  };
  const self = real(REPO_ROOT);
  const entry = fs.readdirSync(nodesDir).find((name) => real(path.join(nodesDir, name)) === self);
  if (!entry) throw new Error(`${nodesDir} does not contain this checkout. Put this repository there, or symlink it.`);
  return `/extensions/${encodeURIComponent(entry)}`;
}

// The served extension must be this checkout, or the run tests some other copy.
async function assertServesThisCheckout(url, extension) {
  const webRoot = path.join(REPO_ROOT, "web");
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".js") || entry.name.endsWith(".css")) files.push(full);
    }
  };
  walk(webRoot);
  for (const file of files) {
    const rel = path.relative(webRoot, file).split(path.sep).join("/");
    const response = await fetch(`${url}${extension}/${rel}`);
    const served = response.ok ? await response.text() : null;
    if (served !== fs.readFileSync(file, "utf8")) {
      throw new Error(
        `${url} does not serve this checkout at ${extension} (${rel}: HTTP ${response.status}${response.ok ? ", content differs" : ""}).`
      );
    }
  }
}

async function stopChild(child) {
  // No pid: the process was never created, so no exit event will come.
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
  await exited;
  clearTimeout(timer);
}

// outDir receives comfyui.log when the server stops.
export async function startComfyUI(outDir) {
  const comfyDir = process.env.COMFYUI_DIR;
  if (!comfyDir) throw new Error("Set COMFYUI_DIR to a ComfyUI checkout that has this repository in custom_nodes.");
  const port = Number(process.env.E2E_PORT || 8199);
  const url = `http://127.0.0.1:${port}`;
  if (await isUp(url)) throw new Error(`Port ${port} is already in use; set E2E_PORT.`);
  const extension = findExtensionUrl(comfyDir);

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "cwie-e2e-"));
  const inputDir = path.join(workDir, "input");
  fs.mkdirSync(inputDir);
  fs.mkdirSync(path.join(workDir, "user"));
  const media = { ...writeMediaFixtures(inputDir), image: writeImageFixture(inputDir) };

  const venvPython = path.join(comfyDir, "venv", "bin", "python");
  const python = process.env.COMFYUI_PYTHON || (fs.existsSync(venvPython) ? venvPython : "python3");
  const args = [
    "main.py", "--cpu", "--listen", "127.0.0.1", "--port", String(port),
    "--user-directory", path.join(workDir, "user"),
    "--input-directory", inputDir,
    "--output-directory", path.join(workDir, "output"),
  ];
  if (process.env.FRONTEND_VERSION) {
    args.push("--front-end-version", `Comfy-Org/ComfyUI_frontend@${process.env.FRONTEND_VERSION}`);
  }
  const logFile = path.join(workDir, "comfyui.log");
  const log = fs.openSync(logFile, "w");
  const child = spawn(python, args, { cwd: comfyDir, stdio: ["ignore", log, log] });
  fs.closeSync(log);
  const spawned = new Promise((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });

  const stop = async () => {
    await stopChild(child);
    fs.copyFileSync(logFile, path.join(outDir, "comfyui.log"));
    fs.rmSync(workDir, { recursive: true, force: true });
  };
  try {
    await spawned;
    await waitUntilUp(url, child, logFile, 300_000);
    await assertServesThisCheckout(url, extension);
  } catch (error) {
    await stop();
    throw error;
  }
  return { url, extension, media, stop };
}
