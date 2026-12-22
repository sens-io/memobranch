import { pathToFileURL } from 'node:url';

try {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const { MemoryVault, principalFromEnv } = await import(pathToFileURL(request.library).href);
  const principal = principalFromEnv();
  if (!principal.tenantId) throw new Error();
  const vault = new MemoryVault(request.root, { principal });
  let result;
  switch (request.action) {
    case 'recall':
      result = await vault.recall(request.text, { maxCharacters: request.limit });
      break;
    case 'explain':
      result = await vault.explain(request.text);
      break;
    case 'capture':
      result = await vault.capture({ content: request.text, scope: 'project', sensitivity: 'internal', extract: false });
      break;
    default: throw new Error();
  }
  process.stdout.write(JSON.stringify(result));
} catch (error) {
  process.stdout.write(JSON.stringify({ failure: /^[A-Z_]{2,60}$/.test(error?.code) ? error.code : 'OPERATION_FAILED' }));
  process.exitCode = 1;
}
