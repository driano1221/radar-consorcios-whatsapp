# Validação cadastral de 58 fatos já confirmados

Em 13/12/2026, foram reavaliados os 58 registros que permaneceram em **Cadastro a conferir** no [ensaio dos 73](validacao-partes-73.csv). O ponto de partida foi a revisão `fb2ed66`. Cada rodada examinou dez registros diferentes e reaplicou as regras aos 58. A [planilha de auditoria](validacao-58-quatro-rodadas.csv) registra a fonte, a rodada da amostra, quando o registro passou e o papel comprovado ou a lacuna encontrada.

| Rodada | Passaram entre os dez naquela rodada | Novos validados entre os 58 | Validados acumulados | A conferir |
|---|---:|---:|---:|---:|
| 1 | 4 | 5 | 5 | 53 |
| 2 | 5 | 7 | 12 | 46 |
| 3 | 3 | 4 | 16 | 42 |
| 4 | 6 | 13 | 29 | 29 |

A cada rodada, o sorteio usou os IDs ordenados dos registros ainda pendentes, excluiu os já estudados e selecionou dez com `random.Random(2026121300 + rodada).sample`. Dos 40 sorteados, 23 passaram até o fim. Outros seis passaram por aplicação das mesmas regras. Como as amostras orientaram os ajustes, os 50% medem o ganho neste lote.

## O que mudou na leitura

- Nas notícias institucionais do Grande ABC, o texto precisa identificar quem agiu e em qual âmbito. Uma reunião regional, uma obra executada por Santo André e uma visita recebida pelo consórcio têm implicações territoriais diferentes.
- Nas normas de inspeção, o cabeçalho e o número identificam o ato. A qualificação do órgão e o primeiro artigo permitem verificar quem responde pelo serviço. A sigla isolada é insuficiente.
- No diário de Campo Belo, a regra liga o trecho do aditamento ao cabeçalho imediatamente anterior e ao início do objeto do mesmo extrato. Em contratos, procura as duas partes na mesma cláusula. Em Catanduvas, a identificação pelo CNPJ diferencia municípios homônimos. [Aditivo do CISOP](https://www.diariomunicipal.com.br/amp/materia/39341D62) · [CNPJ da prefeitura de Catanduvas/PR](https://www.catanduvas.pr.gov.br/pdf/diario_oficial/diario-4177.pdf#page=1)
- As novas regras verificam a integridade do texto, a URL e a compatibilidade com as revisões existentes. Usam a razão social e o CNPJ das bases incorporadas ao Radar. A versão pública preserva a ocultação dos identificadores pessoais.

## Resultado no acervo

Dos 29 validados, cinco têm município documentado e 24 têm alcance regional ou institucional comprovado. Nesses 24, o município fica **não aplicável** e a justificativa aponta o ato. Uma instrução normativa do CIDVAT fora do lote também passou. Na base de referência, as Confirmadas passaram de 196 para 226 e os cadastros a conferir de 255 para 225. Os 451 fatos editorialmente confirmados continuaram com a mesma decisão.

Entre os 29 restantes, a amostra revelou três necessidades distintas. Os contratos com várias prefeituras exigem vincular cada linha a seu instrumento. As mudanças de denominação exigem uma fonte datada que ligue o nome usado no ato ao CNPJ. Nos demais casos, é preciso registrar separadamente município beneficiário, executor e sede quando exercem papéis diferentes. Um exemplo é a compra de equipamento pelo CIS-MIV com destino a Cajuri e sede em Viçosa.
