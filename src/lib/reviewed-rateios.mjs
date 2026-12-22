import { createHash } from 'node:crypto';
import reviews from '../../config/reviewed-rateios.json' with { type: 'json' };
import history from '../../config/consortium-name-history.json' with { type: 'json' };
import places from '../../config/municipios-ibge.json' with { type: 'json' };

const sha = value => createHash('sha256').update(value).digest('hex');
export const rateioReview = (url, id) => reviews.find(entry =>
  entry.url === url || (id && entry.approval?.queueId === id));

export function verifiedRateio(url, body) {
  const entry = rateioReview(url);
  if (!entry || typeof body !== 'string' || sha(body) !== entry.sha256 || !body.includes(entry.evidence)) return;
  const { name, acronym, cnpj, uf, contracts } = entry;
  const tax = cnpj.replace(/\D/g, '');
  const org = history.orgs[tax];

  if (!org?.cnm.some(([, , alias, region]) => alias === acronym && region === uf) ||
      !entry.evidence.includes(`${name} – ${acronym} – CNPJ ${cnpj}`) ||
      !entry.evidence.includes('contratos de rateio, firmados entre') || !contracts.length) return;
  if (!body.includes('repasse de verbas para prestação de serviços públicos na área da saúde')) return;
  const cities = [...new Set(contracts.map(([city]) => city))];

  if (!contracts.every(([city, number, taxId]) => body.includes(`${city.toUpperCase()} ${number} ${taxId}`)) ||
      cities.length !== entry.ibge.length || cities.some((city, i) => places.municipios[entry.ibge[i]] !== city)) return;
  return { name, acronym, cnpj: tax, uf, cities, city: cities.join(' e '), source: url,
    role: 'Municípios contratantes no extrato de rateio', contracts: contracts.length };
}
