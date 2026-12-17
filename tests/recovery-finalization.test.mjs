import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { updateCatalog } from '../scripts/update-catalog.mjs';
import { catalogRecord, loadCatalog } from '../src/lib/catalog.mjs';

test('recuperação conclui triagem e valida base/painel antes de persistir qualquer leitura', async () => {
  const workflow = await readFile(new URL('../.github/workflows/recuperar-textos.yml', import.meta.url), 'utf8');
  const steps = workflow.split(/(?=^      - name:)/m);
  const index = command => steps.findIndex(step => step.includes(command));
  const conclude = index('npm run catalog:update');
  assert.match(steps[conclude], /npm run catalog:update -- --recovery-only/);
  const validate = steps.findIndex((step, i) => i > conclude && /run: npm test\s*$/m.test(step));
  const safety = steps.findIndex(step => /run: node scripts\/check-recovery-safety\.mjs\s*$/m.test(step));
  const publicCheck = index('node scripts/check-public-dashboard.mjs');
  const persist = index('id: persist');
  assert.ok(conclude >= 0, 'íntegra recuperada precisa chegar à conclusão compartilhada antes do commit');
  assert.ok(conclude > index('node scripts/triage-alternative-texts.mjs --apply'));
  assert.ok(validate > conclude && safety > validate && publicCheck > safety && persist > publicCheck,
    'conclusão → testes posteriores → invariantes → painel válido → persistência');
  assert.ok(steps[publicCheck].includes('npm run dashboard:build:public'));
  assert.doesNotMatch(steps[conclude], /^        if:/m, 'a seleção por ID também precisa concluir a leitura');
  assert.doesNotMatch(steps[validate] + steps[publicCheck], /continue-on-error:/);
});

test('estado à frente do acervo só entra pela coleta normal, mesmo com recibo e tentativa salvos', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'radar-recovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = path.join(root, 'data', 'catalogo');
  await mkdir(dir, { recursive: true });
  await mkdir(path.join(root, 'state'));
  const at = '2026-12-14T09:00:00Z';
  const item = { kind: 'news', title: 'Publicação municipal', source: 'Diário',
    url: 'https://example.org/existente', publishedAt: at, classification: { category: 'GERAL', score: 0 } };
  const row = catalogRecord(item, at, at);
  const fresh = { ...item, url: 'https://example.org/novo' };
  const state = {
    observations: { novo: { item: fresh, firstSeenAt: at, lastSeenAt: at } },
    seen: { antigo: { ...item, sentAt: at } },
    recoveryFailures: { [row.id]: { attemptedAt: at, attempts: 2, reason: 'http_403' } },
  };
  const archive = path.join(dir, 'arquivo-coletas.ndjson');
  await writeFile(archive, JSON.stringify(row) + '\n');
  await writeFile(path.join(root, 'state', 'news-state.json'), JSON.stringify(state));
  for (const file of ['atos-identificados.ndjson', 'revisoes-eventos.ndjson', 'textos-artigos.ndjson']) {
    await writeFile(path.join(dir, file), '');
  }
  const safety = (...args) => execFileSync(process.execPath,
    [fileURLToPath(new URL('../scripts/check-recovery-safety.mjs', import.meta.url)), ...args],
    { cwd: root, stdio: 'pipe' });
  safety('--before');
  await assert.rejects(updateCatalog(root, { recoveryOnly: true, history: true }), /histórico/);
  for (let i = 0; i < 2; i++) {
    await updateCatalog(root, { recoveryOnly: true });
    const recovered = await loadCatalog(archive);
    assert.equal(recovered.size, 1);
    assert.equal(recovered.get(row.id).article_attempts, 2);
    assert.equal(recovered.get(row.id).enviado_em, '');
    safety();
  }
  await updateCatalog(root);
  const collected = await loadCatalog(archive);
  assert.equal(collected.size, 2);
  assert.equal(collected.get(row.id).enviado_em, at);
  assert.throws(() => safety(), error => /dados protegidos.*ids.*sent/.test(error.stderr.toString()));
});

test('os dois fluxos reservam tempo para as validações antes e depois do acervo', async () => {
  for (const [file, minimum] of [['radar', 16], ['recuperar-textos', 20]]) {
    const workflow = await readFile(new URL(`../.github/workflows/${file}.yml`, import.meta.url), 'utf8');
    assert.ok(Number(workflow.match(/timeout-minutes: (\d+)/)?.[1]) >= minimum);
    const tests = [...workflow.matchAll(/^ +(?:run: )?npm test\s*$/gm)];
    const update = workflow.indexOf('npm run catalog:update');
    assert.ok(tests[0]?.index < update && tests[1]?.index > update);
  }
});
