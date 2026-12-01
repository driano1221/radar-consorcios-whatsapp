import assert from 'node:assert/strict';
import test from 'node:test';
import { findDifferentWebVersion } from '../src/lib/wa-web-version.mjs';
import { alertMessageId, itemId } from '../src/lib/dedupe.mjs';

test('ignora a versão recusada e o retorno padrão de uma consulta externa que falhou', async () => {
  const rejected = [2, 3000, 42];
  const fallback = [2, 3000, 43];
  assert.equal(await findDifferentWebVersion(rejected,
    async () => ({ isLatest: true, version: rejected }),
    async () => ({ isLatest: false, version: fallback })), undefined);
  assert.deepEqual(await findDifferentWebVersion(rejected,
    async () => { throw new Error('WhatsApp Web indisponível'); },
    async () => ({ isLatest: true, version: fallback })), fallback);
});

test('alerta mantém o identificador do envio dirigido quando volta para a coleta automática', () => {
  const item = { url: 'https://exemplo.gov.br/ato', title: 'Ato confirmado' };
  const id = itemId(item);
  assert.equal(alertMessageId({ ...item, id }), alertMessageId(item));
  assert.match(alertMessageId(item), /^3EB0[A-F0-9]{18}$/);
  assert.notEqual(alertMessageId(item), alertMessageId({ ...item, url: 'https://exemplo.gov.br/outro' }));
});
