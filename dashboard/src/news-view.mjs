import {publicationBucket} from './triage-model.mjs?v=trincheira20261223';

export function isQueuedForDelivery(item) {
  return Boolean(item.deliveryQueued && !item.sentAt && publicationBucket(item)==='accepted' &&
    item.category!=='CONTROLE' && (!item.alertDecision || item.alertDecision==='elegivel'));
}

// The table and the downloadable main base use the same decision and fields.
export function newsRecord(item) {
  const facts=item.editorialReview?.facts||{};
  const decision={accepted:'Confirmada',rejected:'Rejeitada',pending:'Revisar comigo',processing:'Em processamento automático','metadata-open':'Cadastro a conferir'}[publicationBucket(item)];
  const whatsapp=item.sentAt?(decision==='Rejeitada'?'Enviada antes da revisão':'Enviada'):item.category==='CONTROLE'?'Só no painel':decision==='Rejeitada'?'Não enviar':
    item.alertDecision==='historico'?'Sem reenvio':isQueuedForDelivery(item)?'Na fila de envio':
    item.alertDecision==='rejeitado'?'Rejeitado na revisão de envio':
    item.alertDecision==='data_nao_verificada'?'Data original não verificada':
    item.alertDecision==='data_inconsistente'?'Data inconsistente':
    item.alertDecision==='revisao'?'Revisão de envio pendente':
    decision==='Cadastro a conferir'?'Aguarda cadastro':
    ['Revisar comigo','Em processamento automático'].includes(decision)?'Aguarda triagem':
      item.alertDecision==='elegivel'?'Elegível':'Sem envio registrado';
  const meta=item.metadata;
  const parties=meta?.parties;
  const identity=meta?.identity;
  const territory=parties?.territory;
  return {beneficiary:territory?.beneficiario || '',executor:territory?.executor || '',seat:territory?.sede || '',cnpj:identity ? identity.cnpj || '' : parties?.cnpj || '',
    cnpjStatus:identity?.status || '',cnpjSource:identity?.source || identity?.check || '',
    registryUf:identity?.registryUf || '',cnpjDate:identity?.observed || '',cnpjReason:identity?.reason || '',acronym:identity?.acronym || '',
    partyEvidence:identity?.role || parties?.role ||
      (parties ? [parties.city+' ('+parties.cityRole+')',parties.name+' ('+parties.entityRole+')'].join(' · ') : ''),
    nameSource:parties?.nameSource || identity?.changeSource || '',metadataStatus:meta?(meta.accepted?'Validado':'A conferir'):'',
    metadataNotes:meta?.warnings.join(' | ') || '', identitySource:meta?.consortium.basis || '',
    consortiumStatus:meta?.consortium.status || '', municipalityStatus:meta?.municipality.status || '', ufStatus:meta?.uf.status || '',
    editorialDecision:item.baseDecision || '', id:item.id,publication:item.publishedAt||String(item.publishedYear||''),discovered:item.firstSeenAt||'',
    eventDate:item.eventAt||item.eventMonth||'',title:item.title,source:item.source||'',
    consortium:meta?meta.consortium.value:facts.sigla||facts.consorcio||item.consortiumAcronym||item.consortium||item.links?.map(l=>l.name).join('; ')||'',
    municipality:meta?meta.municipality.value:facts.municipio??item.municipality??'',uf:meta?meta.uf.value:facts.uf??item.uf??'',
    category:decision==='Rejeitada'?'—':item.categoryFamily&&item.categoryFamily!=='ATUAÇÃO'?item.categoryFamily:item.categoryDisplay||item.category||'A conferir',
    stage:item.stage||'',decision,whatsapp,alertReason:item.alertReason||'',sentAt:item.sentAt||'',url:item.url,reason:item.reason||''};
}
export function newsCsv(items) {
  const fields={publication:'data_publicacao',discovered:'primeira_coleta',eventDate:'data_fato',title:'noticia',
    consortium:'consorcio',municipality:'municipio',uf:'uf',category:'classificacao',stage:'etapa',decision:'decisao',
    whatsapp:'whatsapp',sentAt:'enviado_em',source:'fonte',url:'link',reason:'motivo',id:'id',editorialDecision:'decisao_editorial',metadataStatus:'validacao_cadastral',consortiumStatus:'validacao_consorcio',municipalityStatus:'validacao_municipio',ufStatus:'validacao_uf',identitySource:'base_identidade',metadataNotes:'divergencias_cadastrais',cnpj:'cnpj_consorcio',partyEvidence:'partes_no_ato',nameSource:'fonte_mudanca_nome',beneficiary:'municipio_beneficiario',executor:'municipio_executor',seat:'sede_consorcio',alertReason:'motivo_alerta',
    cnpjStatus:'situacao_cnpj',cnpjSource:'fonte_ou_consulta_cnpj',cnpjDate:'observado_em',cnpjReason:'pendencia_cnpj',acronym:'sigla_consorcio',registryUf:'uf_cadastral'};
  const cell=value=>'"'+String(value??'').replace(/^[=+@-]/,"'$&").replaceAll('"','""')+'"';
  return '\uFEFF'+[Object.values(fields),...items.map(item=>{const record=newsRecord(item);return Object.keys(fields).map(key=>record[key]);})]
    .map(row=>row.map(cell).join(',')).join('\r\n')+'\r\n';
}
