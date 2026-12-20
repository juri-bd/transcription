import { createWriteStream } from 'node:fs';
import { access, copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const root = fileURLToPath(new URL('../', import.meta.url));
const version = 'v2.0.4';
const releases = 'https://github.com/k2-fsa/sherpa-onnx/releases/download';
const runtime = join(root, 'tools', 'sherpa-onnx');
const models = join(root, 'models', 'diarization');
const binary = `sherpa-onnx-offline-speaker-diarization${process.platform === 'win32' ? '.exe' : ''}`;

async function exists(path) {
  try { await access(path); return true; } catch { return false; }
}

async function download(url, destination) {
  const response = await fetch(url);
  if (!response.ok || !response.body) throw new Error(`Download failed (${response.status}): ${url}`);
  await pipeline(Readable.fromWeb(response.body), createWriteStream(destination));
}

async function installRuntime(temp) {
  if (await exists(join(runtime, 'bin', binary))) return;
  let platform;
  if (process.platform === 'darwin' && ['arm64', 'x64'].includes(process.arch)) {
    platform = `osx-${process.arch}-shared-no-tts`;
  } else if (process.platform === 'win32' && process.arch === 'x64') {
    platform = 'win-x64-shared-MT-Release-no-tts';
  } else {
    throw new Error('Install the Sherpa-ONNX offline speaker-diarization executable on your PATH for this platform.');
  }
  const name = `sherpa-onnx-${version}-${platform}`;
  const archive = join(temp, 'runtime.tar.bz2');
  await download(`${releases}/${version}/${name}.tar.bz2`, archive);
  const entries = execFileSync('tar', ['-tjf', archive], { encoding: 'utf8' }).split(/\r?\n/);
  const files = entries.filter((entry) => entry.endsWith(`/bin/${binary}`) || /\/(?:bin|lib)\/[^/]+\.(?:dylib|dll)$/i.test(entry));
  if (!files.some((entry) => entry.endsWith(`/bin/${binary}`))) throw new Error('Speaker diarization executable missing from release.');
  await mkdir(runtime, { recursive: true });
  execFileSync('tar', ['-xjf', archive, '-C', runtime, '--strip-components', '1', ...files]);
  if (process.platform === 'win32' && await exists(join(runtime, 'lib'))) {
    for (const file of await readdir(join(runtime, 'lib'))) {
      if (file.endsWith('.dll')) await copyFile(join(runtime, 'lib', file), join(runtime, 'bin', file));
    }
  }
}

async function installModels(temp) {
  await mkdir(models, { recursive: true });
  if (!await exists(join(models, 'model.int8.onnx'))) {
    const archive = join(temp, 'segmentation.tar.bz2');
    const name = 'sherpa-onnx-pyannote-segmentation-3-0';
    await download(`${releases}/speaker-segmentation-models/${name}.tar.bz2`, archive);
    execFileSync('tar', ['-xjf', archive, '-C', models, '--strip-components', '1', `${name}/model.int8.onnx`, `${name}/LICENSE`]);
  }
  const embedding = 'nemo_en_titanet_small.onnx';
  if (!await exists(join(models, embedding))) {
    await download(`${releases}/speaker-recongition-models/${embedding}`, join(temp, embedding));
    await copyFile(join(temp, embedding), join(models, embedding));
  }
}

const temp = await mkdtemp(join(tmpdir(), 'transcription-speakers-'));
try {
  await installRuntime(temp);
  await installModels(temp);
  console.log('Local speaker diarization is ready.');
} finally {
  await rm(temp, { recursive: true, force: true });
}
