import { lstat, mkdir, open, opendir, realpath, rmdir, unlink } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { z } from 'zod';
import { AgentMemoryError } from './errors.js';
import { readBoundedFile } from './directory-import.js';
import { authorize } from './policy.js';
import { throwIfCancelled } from './operation.js';
import { bundleFilename, bundleLimit, bundleAction, type BundleResult } from './wiki-bundle.js';
import type { MemoryVault } from './vault.js';

const directory = z
  .string()
  .min(1)
  .max(4096)
  .refine((s) => s.trim() === s && !s.includes('\0'));
const inputSchema = z.discriminatedUnion('action', [
  bundleAction.options[0].extend({ directory }),
  bundleAction.options[1].omit({ files: true }).extend({ directory }),
]);
export type BundleDirectoryAction = z.input<typeof inputSchema>;
type Validate = () => Promise<void>;
type Publisher = (files: Record<string, string>, validate: Validate) => Promise<void>;
function fail(message: string): never {
  throw new AgentMemoryError('VALIDATION_FAILED', message);
}
async function read(root: string) {
  const files: Record<string, string> = {};
  const identity = await lstat(root);
  if (!identity.isDirectory() || (await realpath(root)) !== root)
    fail('Choose a regular, non-linked bundle directory');
  let remaining = bundleLimit;
  const decoder = new TextDecoder('utf8', { fatal: true });
  for await (const file of await opendir(root)) {
    throwIfCancelled();
    if (file.name === '.DS_Store') continue;
    if (!file.isFile() || !bundleFilename.test(file.name) || Object.keys(files).length >= 26)
      fail('Use only the original index and selected Markdown pages');
    const bytes = await readBoundedFile(root, join(root, file.name), remaining);
    remaining -= bytes.length;
    try {
      files[file.name] = decoder.decode(bytes);
    } catch {
      fail('Bundle requires valid UTF-8');
    }
  }
  const end = await lstat(root);
  if (end.dev !== identity.dev || end.ino !== identity.ino || end.ctimeMs !== identity.ctimeMs)
    fail('Bundle changed while reading');
  return files;
}

async function publish(root: string, files: Record<string, string>, validate: Validate) {
  await validate();
  if ((await realpath(dirname(root))) !== dirname(root)) fail('Output location changed');
  await mkdir(root, { mode: 0o700 });
  const identity = await lstat(root);
  const created: { file: string; dev: number; ino: number }[] = [];
  const check = async () => {
    const now = await lstat(root);
    if (!now.isDirectory() || now.dev !== identity.dev || now.ino !== identity.ino || (await realpath(root)) !== root)
      fail('Output directory changed');
  };
  try {
    // Index is written last and only after checking project and page eligibility.
    for (const name of [...Object.keys(files).filter((n) => n !== 'index.md'), 'index.md']) {
      throwIfCancelled();
      if (name === 'index.md') await validate();
      await check();
      const file = join(root, name);
      const handle = await open(file, 'wx', 0o600);
      try {
        const { dev, ino } = await handle.stat();
        created.push({ file, dev, ino });
        throwIfCancelled();
        await handle.writeFile(files[name]!, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
    }
    await check();
    await validate();
  } catch (error) {
    // Never delete an existing directory tree or any files not created here.
    try {
      for (const item of created.reverse()) {
        await check();
        const file = await lstat(item.file);
        if (file.dev !== item.dev || file.ino !== item.ino) fail('Published file changed');
        await unlink(item.file);
      }
      await check();
      await rmdir(root);
    } catch {
      fail('Publication stopped. Some plaintext may remain in the chosen directory. Check it before retrying.');
    }
    throw error;
  }
}

/** Host-only adapter. No file paths from notes or web requests. */
export async function exchangeDirectory(
  vault: MemoryVault,
  input: unknown,
  run: (args: unknown, destination: string, publish?: Publisher) => Promise<BundleResult>
) {
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) fail('Select a new output directory or a complete returned folder and its review approval');
  authorize(vault.principal, 'read');
  const { directory, ...args } = parsed.data;
  const path = resolve(directory);
  if (path === dirname(path)) fail('Select a dedicated folder');
  const parent = await realpath(dirname(path)),
    root = await realpath(vault.root),
    out = join(parent, basename(path));
  if (out === root || out.startsWith(root + sep)) fail('Choose a folder outside the vault');
  const stat = await lstat(out).catch((err) => {
    if (err.code === 'ENOENT') return undefined;
    throw err;
  });
  if (args.action === 'export' && stat) fail('Choose a new output directory. Existing paths are never replaced');
  if (args.action === 'return' && !stat?.isDirectory()) fail('Choose the directory containing the edited bundle');
  const result =
    args.action === 'export'
      ? await run(args, out, (files, validate) => publish(out, files, validate))
      : await run({ ...args, files: await read(out) }, out);
  if (result.status === 'exported')
    return { status: result.status, directory: out, pages: result.pages, notice: result.notice };
  return { directory: out, ...result };
}
