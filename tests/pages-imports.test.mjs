import test from 'node:test';
import { register } from 'node:module';

// O job de Pages executa o gerador sem npm ci. O runner do Node isola
// este arquivo em processo próprio, inclusive quando há pacotes instalados.
test('o painel carrega sem dependências externas do coletor', async () => {
  const loader = `
    export async function resolve(specifier, context, next) {
      const result = await next(specifier, context);
      if (result.url.includes('/node_modules/')) throw new Error('Dependência externa do painel: ' + specifier);
      return result;
    }
  `;
  register('data:text/javascript,' + encodeURIComponent(loader));
  await import('../scripts/build-dashboard.mjs');
});
