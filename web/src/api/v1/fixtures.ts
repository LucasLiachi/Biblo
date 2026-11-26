/**
 * Fixtures deterministas da API v1: 2 bibliotecas, 12 notas em `knowledge/<AREA>/<SUBAREA>` na `second-brain`,
 * 2 notas na `rascunhos`, revisões de todos os tipos, links (um quebrado), tags, anexos, entregas do Vegapunk,
 * clientes e a taxonomia das 11 áreas (Vegapunk `CONTRATO.md` § 7).
 *
 * `createFixtures()` devolve sempre uma cópia nova: mexer nela não vaza para outro teste.
 */
import type {
  ApiClient,
  Attachment,
  Delivery,
  Folder,
  Frontmatter,
  Id,
  Library,
  Note,
  NoteRef,
  NoteRevision,
  RevisionAuthor,
  RevisionType,
  Taxonomy,
} from "./types";
import { extractTags, fakeSha256, hashText, parseEmbeds } from "./wiki";

export const TAXONOMY: Taxonomy = {
  areas: [
    { code: "TEC", name: "Tecnologia", subareas: sub(["IA", "Inteligência Artificial"], ["DEV", "Desenvolvimento"], ["SEG", "Segurança"], ["INF", "Infraestrutura"], ["DADOS", "Dados"], ["FRR", "Ferramentas"]) },
    { code: "ADM", name: "Administração", subareas: sub(["GEST", "Gestão e Liderança"], ["MKT", "Marketing e Vendas"], ["FIN", "Finanças"], ["RH", "Recursos Humanos"], ["ESTR", "Planejamento Estratégico"]) },
    { code: "HUM", name: "Ciências Humanas", subareas: sub(["EDU", "Educação"], ["HIS", "História"], ["PSI", "Psicologia"], ["FIL", "Filosofia"]) },
    { code: "EXA", name: "Ciências Exatas", subareas: sub(["MAT", "Matemática"], ["FIS", "Física"], ["QUI", "Química"], ["EST", "Estatística"]) },
    { code: "SAU", name: "Ciências da Saúde", subareas: sub(["MED", "Medicina"], ["NUT", "Nutrição"], ["FAR", "Farmácia"]) },
    { code: "SOC", name: "Sociais Aplicadas", subareas: sub(["DIR", "Direito"], ["COM", "Comunicação"], ["ECO", "Economia"], ["SOC", "Sociologia"]) },
    { code: "BIO", name: "Ciências Biológicas", subareas: sub(["GEN", "Genética"], ["ECO", "Ecologia"], ["MIC", "Microbiologia"]) },
    { code: "LLA", name: "Linguística, Letras e Artes", subareas: sub(["LET", "Letras"], ["LIN", "Linguística"]) },
    { code: "IDI", name: "Idiomas", subareas: sub(["EN", "Inglês"], ["ES", "Espanhol"], ["JP", "Japonês"]) },
    { code: "ENG", name: "Engenharias", subareas: sub(["CIV", "Civil"], ["ELE", "Elétrica"], ["PRO", "Produção"]) },
    { code: "AGR", name: "Ciências Agrárias", subareas: sub(["AGRO", "Agronomia"], ["VET", "Veterinária"]) },
  ],
};

function sub(...pairs: Array<[string, string]>) {
  return pairs.map(([code, name]) => ({ code, name }));
}

export const FIXTURE_IDS = {
  secondBrain: "lib-second-brain",
  rascunhos: "lib-rascunhos",
  folderKnowledge: "fld-knowledge",
  folderRecursos: "fld-recursos",
  folderTec: "fld-tec",
  folderTecIa: "fld-tec-ia",
  folderTecDev: "fld-tec-dev",
  folderTecSeg: "fld-tec-seg",
  folderTecDados: "fld-tec-dados",
  folderAdm: "fld-adm",
  folderAdmFin: "fld-adm-fin",
  folderAdmGest: "fld-adm-gest",
  folderHum: "fld-hum",
  folderHumFil: "fld-hum-fil",
  folderIdi: "fld-idi",
  folderIdiEn: "fld-idi-en",
  folderRecursosTec: "fld-rec-tec",
  folderRecursosTecIa: "fld-rec-tec-ia",
  folderIdeias: "fld-ideias",
  transformers: "note-transformers",
  attention: "note-attention",
  embeddings: "note-embeddings",
  rag: "note-rag",
  ragDuplicate: "note-rag-duplicata",
  tdd: "note-tdd",
  hostile: "note-sanitizacao",
  pgvector: "note-pgvector",
  cashFlow: "note-fluxo-de-caixa",
  leadership: "note-lideranca",
  orphan: "note-epistemologia",
  longNote: "note-phrasal-verbs",
  ideas: "note-ideias",
  outOfTaxonomy: "note-fora-da-taxonomia",
  /** Alvo do wikilink quebrado (nenhuma nota tem este slug ou título). */
  brokenTarget: "nota-inexistente",
  attachmentPng: "att-diagrama",
  attachmentPdf: "att-artigo",
  attachmentExcalidraw: "att-excalidraw",
  deliveryCriar: "dlv-criar",
  deliveryRevisar: "dlv-revisar",
} as const;

const ID = FIXTURE_IDS;

export interface Fixtures {
  taxonomy: Taxonomy;
  libraries: Library[];
  folders: Folder[];
  notes: Note[];
  revisions: NoteRevision[];
  attachments: Attachment[];
  /** Conteúdo textual dos anexos (o mock devolve como bytes). */
  attachmentContents: Record<Id, string>;
  deliveries: Delivery[];
  clients: ApiClient[];
}

/** Relógio fixo: `t(0)` = 2026-06-01T09:00:00Z, cada unidade = 1 hora. */
const t = (hours: number) => new Date(Date.UTC(2026, 5, 1, 9) + hours * 3_600_000).toISOString();

const SLUG = {
  transformers: "2026-06-12_TEC_IA_CORE_transformers-arquitetura_v01",
  attention: "2026-06-10_TEC_IA_CORE_mecanismo-de-atencao_v01",
  embeddings: "2026-06-11_TEC_IA_CORE_embeddings-vetoriais_v01",
  rag: "2026-06-15_TEC_IA_CORE_retrieval-augmented-generation_v01",
  ragDuplicate: "2026-07-01_TEC_IA_SUPPORT_geracao-aumentada-por-recuperacao_v01",
  tdd: "2026-06-20_TEC_DEV_CORE_desenvolvimento-orientado-a-testes_v01",
  hostile: "2026-10-30_TEC_SEG_SUPPORT_sanitizacao-de-markdown_v01",
  pgvector: "2026-06-18_TEC_DADOS_SUPPORT_indices-vetoriais-pgvector_v01",
  cashFlow: "2026-06-22_ADM_FIN_CORE_fluxo-de-caixa_v01",
  leadership: "2026-06-23_ADM_GEST_CORE_lideranca-situacional_v01",
  orphan: "2026-06-25_HUM_FIL_CORE_epistemologia_v01",
  longNote: "2026-06-26_IDI_EN_SUPPORT_phrasal-verbs_v01",
};

function header(title: string, tags: string[], area: string, subarea: string, tipo: string, resumo: string) {
  return [
    `> **Título:** ${title}`,
    `> **Tags:** ${tags.map((x) => `#${x}`).join(", ")}`,
    `> **Grande Área:** ${area}`,
    `> **Subárea:** ${subarea}`,
    `> **Tipo:** ${tipo}`,
    `> **Resumo:** ${resumo}`,
  ].join("\n");
}

function fm(id: number, tipo: string, fontes: string[], tags: string[]): Frontmatter {
  return { id_criacao: id, tipo, fontes, tags };
}

interface RevSpec {
  author: RevisionAuthor;
  type: RevisionType;
  body: string;
  label?: string;
  message?: string;
  at: number;
}

interface NoteSpec {
  id: Id;
  library_id: Id;
  folder_id: Id | null;
  folder_path: string;
  slug: string;
  title: string;
  area: string | null;
  subarea: string | null;
  frontmatter: Frontmatter;
  revisions: RevSpec[];
  status?: Note["status"];
}

const transformersV1 = [
  header("Arquitetura Transformer", ["ia", "deep-learning"], "TEC", "IA", "CORE", "Rede baseada só em atenção, sem recorrência."),
  "",
  "## 🧠 [[Arquitetura Transformer]]",
  `O Transformer troca a recorrência pelo [[${SLUG.attention}|mecanismo de atenção]].`,
  `As entradas viram [[${SLUG.embeddings}#Definição|embeddings]] antes do encoder.`,
  "Ver também [[nota-inexistente]].",
  "",
  "![[diagrama-transformers.png]]",
].join("\n");

const transformersV3 = `${transformersV1}\n\n## Encoder\nPilha de camadas de atenção e feed-forward.`;
const transformersV4 = `${transformersV3}\n\n## 📊 Resumo Executivo\nParalelizável, escala bem.`;
const transformersV6 = `${transformersV1}\n\n## Encoder\nPilha de camadas de atenção.\n\n(rascunho em edição)`;

const LONG_BODY = [
  header("Phrasal verbs", ["ingles", "gramatica"], "IDI", "EN", "SUPPORT", "Verbos com partícula e sentido idiomático."),
  "",
  "## 🧠 [[Phrasal verbs]]",
  ...Array.from({ length: 90 }, (_, i) => `Exemplo ${i + 1}: look up, give in, run out, carry on, put off.`),
].join("\n");

function noteSpecs(): NoteSpec[] {
  const k = "knowledge";
  return [
    {
      id: ID.transformers,
      library_id: ID.secondBrain,
      folder_id: ID.folderTecIa,
      folder_path: `${k}/TEC_Tecnologia/IA_Inteligencia-Artificial`,
      slug: SLUG.transformers,
      title: "Arquitetura Transformer",
      area: "TEC",
      subarea: "IA",
      frontmatter: fm(202606120900, "permanente", ["https://arxiv.org/abs/1706.03762"], ["ia", "deep-learning"]), // ds-allow-url: fonte citada no frontmatter de exemplo
      revisions: [
        { author: "importacao", type: "manual", body: transformersV1, message: "Importado do second-brain", at: 270 },
        { author: "humano", type: "autosave", body: `${transformersV1}\n\n## Encoder`, at: 300 },
        { author: "humano", type: "manual", body: transformersV3, at: 301 },
        { author: "humano", type: "nomeada", body: transformersV4, label: "Revisada para a prova", message: "Resumo executivo", at: 320 },
        { author: "humano", type: "restauracao", body: transformersV3, label: "Restaurada da v3", at: 340 },
        { author: "humano", type: "autosave", body: transformersV6, at: 341 },
      ],
    },
    {
      id: ID.attention,
      library_id: ID.secondBrain,
      folder_id: ID.folderTecIa,
      folder_path: `${k}/TEC_Tecnologia/IA_Inteligencia-Artificial`,
      slug: SLUG.attention,
      title: "Mecanismo de atenção",
      area: "TEC",
      subarea: "IA",
      frontmatter: fm(202606100900, "permanente", ["recursos/TEC_Tecnologia/IA_Inteligencia-Artificial/attention.pdf"], ["ia"]),
      revisions: [
        {
          author: "importacao",
          type: "manual",
          at: 220,
          body: [
            header("Mecanismo de atenção", ["ia", "nlp"], "TEC", "IA", "CORE", "Pondera partes da entrada por relevância."),
            "",
            "## 🧠 [[Mecanismo de atenção]]",
            "A atenção calcula pesos entre consultas, chaves e valores.",
            `Base do [[${SLUG.transformers}#Encoder]].`,
            "",
            "![[artigo-attention.pdf]]",
          ].join("\n"),
        },
      ],
    },
    {
      id: ID.embeddings,
      library_id: ID.secondBrain,
      folder_id: ID.folderTecIa,
      folder_path: `${k}/TEC_Tecnologia/IA_Inteligencia-Artificial`,
      slug: SLUG.embeddings,
      title: "Embeddings vetoriais",
      area: "TEC",
      subarea: "IA",
      frontmatter: fm(202606110900, "permanente", ["https://example.org/embeddings"], ["ia", "nlp"]), // ds-allow-url: fonte citada no frontmatter de exemplo
      revisions: [
        {
          author: "importacao",
          type: "manual",
          at: 240,
          body: [
            header("Embeddings vetoriais", ["ia", "nlp"], "TEC", "IA", "CORE", "Texto representado como vetor denso."),
            "",
            "## Definição",
            "Um embedding mapeia tokens para vetores em que proximidade indica semelhança.",
          ].join("\n"),
        },
      ],
    },
    {
      id: ID.rag,
      library_id: ID.secondBrain,
      folder_id: ID.folderTecIa,
      folder_path: `${k}/TEC_Tecnologia/IA_Inteligencia-Artificial`,
      slug: SLUG.rag,
      title: "Retrieval-Augmented Generation",
      area: "TEC",
      subarea: "IA",
      frontmatter: fm(202606150900, "permanente", ["https://arxiv.org/abs/2005.11401"], ["ia", "rag"]), // ds-allow-url: fonte citada no frontmatter de exemplo
      revisions: [
        {
          author: "importacao",
          type: "manual",
          at: 340,
          body: [
            header("Retrieval-Augmented Generation", ["ia", "rag"], "TEC", "IA", "CORE", "Busca antes de gerar."),
            "",
            "## 🧠 [[Retrieval-Augmented Generation]]",
            "Recupera trechos por embeddings vetoriais e os passa ao modelo.",
            "Usa [[Mecanismo de atenção]] no gerador.",
            `Índice em [[${SLUG.pgvector}]].`,
          ].join("\n"),
        },
      ],
    },
    {
      id: ID.ragDuplicate,
      library_id: ID.secondBrain,
      folder_id: ID.folderTecIa,
      folder_path: `${k}/TEC_Tecnologia/IA_Inteligencia-Artificial`,
      slug: SLUG.ragDuplicate,
      title: "Geração aumentada por recuperação",
      area: "TEC",
      subarea: "IA",
      frontmatter: fm(202607010900, "rascunho", ["https://example.org/rag-pt"], ["ia", "rag"]), // ds-allow-url: fonte citada no frontmatter de exemplo
      revisions: [
        {
          author: "humano",
          type: "manual",
          at: 720,
          body: [
            header("Geração aumentada por recuperação", ["ia", "rag"], "TEC", "IA", "SUPPORT", "Provável duplicata de RAG."),
            "",
            `Mesmo conceito de [[${SLUG.rag}]], em português.`,
          ].join("\n"),
        },
      ],
    },
    {
      id: ID.tdd,
      library_id: ID.secondBrain,
      folder_id: ID.folderTecDev,
      folder_path: `${k}/TEC_Tecnologia/DEV_Desenvolvimento`,
      slug: SLUG.tdd,
      title: "Desenvolvimento orientado a testes",
      area: "TEC",
      subarea: "DEV",
      frontmatter: fm(202606200900, "permanente", ["https://example.org/tdd"], ["dev", "testes"]), // ds-allow-url: fonte citada no frontmatter de exemplo
      revisions: [
        {
          author: "importacao",
          type: "manual",
          at: 460,
          body: [
            header("Desenvolvimento orientado a testes", ["dev", "testes"], "TEC", "DEV", "CORE", "Vermelho, verde, refatorar."),
            "",
            "Escreva o teste, veja falhar, implemente o mínimo.",
            `Exemplo aplicado em [[${SLUG.rag}]].`,
          ].join("\n"),
        },
      ],
    },
    {
      // Conteúdo hostil vindo da web pelo Vegapunk (CA9 do editor): nada disto pode executar.
      id: ID.hostile,
      library_id: ID.secondBrain,
      folder_id: ID.folderTecSeg,
      folder_path: `${k}/TEC_Tecnologia/SEG_Seguranca`,
      slug: SLUG.hostile,
      title: "Sanitização de markdown",
      area: "TEC",
      subarea: "SEG",
      frontmatter: fm(202610300900, "literatura", ["https://example.org/xss"], ["seguranca", "xss"]), // ds-allow-url: fonte citada no frontmatter de exemplo
      revisions: [
        {
          author: "vegapunk",
          type: "entrega",
          at: 3600,
          message: "Entrega do Vegapunk",
          body: [
            header("Sanitização de markdown", ["seguranca", "xss"], "TEC", "SEG", "SUPPORT", "Conteúdo de terceiros é hostil por padrão."),
            "",
            "<script>alert('xss')</script>",
            '<img src="x" onerror="alert(1)">',
            "[clique aqui](javascript:alert(1))",
            "[dados](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)",
            "![imagem externa](https://example.org/rastreio.png)", // ds-allow-url: fonte citada no frontmatter de exemplo
          ].join("\n"),
        },
      ],
    },
    {
      id: ID.pgvector,
      library_id: ID.secondBrain,
      folder_id: ID.folderTecDados,
      folder_path: `${k}/TEC_Tecnologia/DADOS_Dados`,
      slug: SLUG.pgvector,
      title: "Índices vetoriais (pgvector)",
      area: "TEC",
      subarea: "DADOS",
      frontmatter: fm(202606180900, "permanente", ["https://github.com/pgvector/pgvector"], ["dados", "postgres"]), // ds-allow-url: fonte citada no frontmatter de exemplo
      revisions: [
        {
          author: "importacao",
          type: "manual",
          at: 410,
          body: [
            header("Índices vetoriais (pgvector)", ["dados", "postgres"], "TEC", "DADOS", "SUPPORT", "HNSW e IVFFlat no Postgres."),
            "",
            `Guarda [[${SLUG.embeddings}]] com índice HNSW.`,
          ].join("\n"),
        },
        {
          author: "vegapunk",
          type: "entrega",
          at: 3672,
          message: "Revisão entregue pelo Vegapunk",
          body: [
            header("Índices vetoriais (pgvector)", ["dados", "postgres"], "TEC", "DADOS", "SUPPORT", "HNSW e IVFFlat no Postgres."),
            "",
            `Guarda [[${SLUG.embeddings}]] com índice HNSW.`,
            "IVFFlat é mais barato de construir; HNSW responde mais rápido.",
          ].join("\n"),
        },
      ],
    },
    {
      id: ID.cashFlow,
      library_id: ID.secondBrain,
      folder_id: ID.folderAdmFin,
      folder_path: `${k}/ADM_Administracao/FIN_Financas`,
      slug: SLUG.cashFlow,
      title: "Fluxo de caixa",
      area: "ADM",
      subarea: "FIN",
      frontmatter: fm(202606220900, "permanente", ["https://example.org/fluxo"], ["financas"]), // ds-allow-url: fonte citada no frontmatter de exemplo
      revisions: [
        {
          author: "importacao",
          type: "manual",
          at: 510,
          body: [
            header("Fluxo de caixa", ["financas"], "ADM", "FIN", "CORE", "Entradas e saídas no tempo."),
            "",
            `Decisões de caixa dependem de [[${SLUG.leadership}]].`,
          ].join("\n"),
        },
      ],
    },
    {
      id: ID.leadership,
      library_id: ID.secondBrain,
      folder_id: ID.folderAdmGest,
      folder_path: `${k}/ADM_Administracao/GEST_Gestao-Lideranca`,
      slug: SLUG.leadership,
      title: "Liderança situacional",
      area: "ADM",
      subarea: "GEST",
      // Sem fonte (verificação de saúde do ED-T10).
      frontmatter: fm(202606230900, "permanente", [], ["gestao"]),
      revisions: [
        {
          author: "importacao",
          type: "manual",
          at: 530,
          body: [
            header("Liderança situacional", ["gestao"], "ADM", "GEST", "CORE", "Estilo conforme a maturidade da equipe."),
            "",
            "Dirigir, orientar, apoiar, delegar.",
          ].join("\n"),
        },
      ],
    },
    {
      // Órfã: ninguém linka e ela não linka ninguém.
      id: ID.orphan,
      library_id: ID.secondBrain,
      folder_id: ID.folderHumFil,
      folder_path: `${k}/HUM_Ciencias-Humanas/FIL_Filosofia`,
      slug: SLUG.orphan,
      title: "Epistemologia",
      area: "HUM",
      subarea: "FIL",
      frontmatter: fm(202606250900, "permanente", ["https://example.org/epistemologia"], ["filosofia"]), // ds-allow-url: fonte citada no frontmatter de exemplo
      revisions: [
        {
          author: "importacao",
          type: "manual",
          at: 580,
          body: [
            header("Epistemologia", ["filosofia"], "HUM", "FIL", "CORE", "Teoria do conhecimento."),
            "",
            "Estuda a natureza, as fontes e os limites do conhecimento.",
          ].join("\n"),
        },
      ],
    },
    {
      // Muito longa (> 800 palavras, CONTRATO § 4).
      id: ID.longNote,
      library_id: ID.secondBrain,
      folder_id: ID.folderIdiEn,
      folder_path: `${k}/IDI_Idiomas/EN_Ingles`,
      slug: SLUG.longNote,
      title: "Phrasal verbs",
      area: "IDI",
      subarea: "EN",
      frontmatter: fm(202606260900, "literatura", ["https://example.org/phrasal"], ["ingles"]), // ds-allow-url: fonte citada no frontmatter de exemplo
      revisions: [{ author: "importacao", type: "manual", at: 600, body: LONG_BODY }],
    },
    {
      id: ID.ideas,
      library_id: ID.rascunhos,
      folder_id: ID.folderIdeias,
      folder_path: "ideias",
      slug: "ideias-soltas",
      title: "Ideias soltas",
      area: null,
      subarea: null,
      frontmatter: {},
      revisions: [
        { author: "humano", type: "autosave", at: 900, body: "# Ideias soltas\n- ligar [[Epistemologia]] a #pesquisa" },
        { author: "humano", type: "manual", at: 901, body: "# Ideias soltas\n- ligar [[Epistemologia]] a #pesquisa\n- revisar RAG" },
      ],
    },
    {
      // Fora da taxonomia (só possível em biblioteca sem validação).
      id: ID.outOfTaxonomy,
      library_id: ID.rascunhos,
      folder_id: null,
      folder_path: "",
      slug: "fora-da-taxonomia",
      title: "Fora da taxonomia",
      area: "SOC",
      subarea: "XYZ",
      frontmatter: { tipo: "rascunho", tags: ["pendente"] },
      revisions: [{ author: "humano", type: "manual", at: 910, body: "# Fora da taxonomia\nSubárea inexistente." }],
    },
  ];
}

function folders(): Folder[] {
  const f = (id: Id, library_id: Id, parent_id: Id | null, name: string, path: string): Folder => ({
    id,
    library_id,
    parent_id,
    name,
    path,
  });
  const sb = ID.secondBrain;
  return [
    f(ID.folderKnowledge, sb, null, "knowledge", "knowledge"),
    f(ID.folderRecursos, sb, null, "recursos", "recursos"),
    f(ID.folderTec, sb, ID.folderKnowledge, "TEC_Tecnologia", "knowledge/TEC_Tecnologia"),
    f(ID.folderTecIa, sb, ID.folderTec, "IA_Inteligencia-Artificial", "knowledge/TEC_Tecnologia/IA_Inteligencia-Artificial"),
    f(ID.folderTecDev, sb, ID.folderTec, "DEV_Desenvolvimento", "knowledge/TEC_Tecnologia/DEV_Desenvolvimento"),
    f(ID.folderTecSeg, sb, ID.folderTec, "SEG_Seguranca", "knowledge/TEC_Tecnologia/SEG_Seguranca"),
    f(ID.folderTecDados, sb, ID.folderTec, "DADOS_Dados", "knowledge/TEC_Tecnologia/DADOS_Dados"),
    f(ID.folderAdm, sb, ID.folderKnowledge, "ADM_Administracao", "knowledge/ADM_Administracao"),
    f(ID.folderAdmFin, sb, ID.folderAdm, "FIN_Financas", "knowledge/ADM_Administracao/FIN_Financas"),
    f(ID.folderAdmGest, sb, ID.folderAdm, "GEST_Gestao-Lideranca", "knowledge/ADM_Administracao/GEST_Gestao-Lideranca"),
    f(ID.folderHum, sb, ID.folderKnowledge, "HUM_Ciencias-Humanas", "knowledge/HUM_Ciencias-Humanas"),
    f(ID.folderHumFil, sb, ID.folderHum, "FIL_Filosofia", "knowledge/HUM_Ciencias-Humanas/FIL_Filosofia"),
    f(ID.folderIdi, sb, ID.folderKnowledge, "IDI_Idiomas", "knowledge/IDI_Idiomas"),
    f(ID.folderIdiEn, sb, ID.folderIdi, "EN_Ingles", "knowledge/IDI_Idiomas/EN_Ingles"),
    f(ID.folderRecursosTec, sb, ID.folderRecursos, "TEC_Tecnologia", "recursos/TEC_Tecnologia"),
    f(ID.folderRecursosTecIa, sb, ID.folderRecursosTec, "IA_Inteligencia-Artificial", "recursos/TEC_Tecnologia/IA_Inteligencia-Artificial"),
    f(ID.folderIdeias, ID.rascunhos, null, "ideias", "ideias"),
  ];
}

export const revisionId = (noteId: Id, n: number) => `${noteId}-r${n}`;

export function toRef(n: Pick<Note, "id" | "library_id" | "slug" | "title" | "area" | "subarea" | "status">): NoteRef {
  return { id: n.id, library_id: n.library_id, slug: n.slug, title: n.title, area: n.area, subarea: n.subarea, status: n.status };
}

export function createFixtures(): Fixtures {
  const notes: Note[] = [];
  const revisions: NoteRevision[] = [];
  for (const s of noteSpecs()) {
    s.revisions.forEach((r, i) => {
      revisions.push({
        id: revisionId(s.id, i + 1),
        note_id: s.id,
        number: i + 1,
        author: r.author,
        type: r.type,
        label: r.label ?? null,
        message: r.message ?? null,
        created_at: t(r.at),
        body: r.body,
        frontmatter: structuredClone(s.frontmatter),
      });
    });
    const first = s.revisions[0];
    const last = s.revisions[s.revisions.length - 1];
    notes.push({
      id: s.id,
      library_id: s.library_id,
      folder_id: s.folder_id,
      folder_path: s.folder_path,
      slug: s.slug,
      title: s.title,
      area: s.area,
      subarea: s.subarea,
      status: s.status ?? "ativa",
      current_revision: s.revisions.length,
      content_hash: hashText(last.body),
      tags: extractTags(s.frontmatter, last.body),
      updated_at: t(last.at),
      frontmatter: structuredClone(s.frontmatter),
      body: last.body,
      created_at: t(first.at),
      created_by: first.author,
      updated_by: last.author,
    });
  }

  const attachmentContents: Record<Id, string> = {
    [ID.attachmentPng]: "\x89PNG\r\n\x1a\n(diagrama)",
    [ID.attachmentPdf]: "%PDF-1.4\n(attention is all you need)",
    [ID.attachmentExcalidraw]: JSON.stringify({ type: "excalidraw", version: 2, elements: [] }),
  };
  const rawAttachments: Array<Omit<Attachment, "used_by" | "size" | "sha256">> = [
    { id: ID.attachmentPng, library_id: ID.secondBrain, folder_id: null, name: "diagrama-transformers.png", mime: "image/png", origin: "importacao", created_at: t(270) },
    { id: ID.attachmentPdf, library_id: ID.secondBrain, folder_id: null, name: "artigo-attention.pdf", mime: "application/pdf", origin: "importacao", created_at: t(220) },
    { id: ID.attachmentExcalidraw, library_id: ID.secondBrain, folder_id: null, name: "arquitetura-rag.excalidraw", mime: "application/json", origin: "humano", created_at: t(350) },
  ];
  const attachments: Attachment[] = rawAttachments.map((a) => ({
    ...a,
    size: new TextEncoder().encode(attachmentContents[a.id]).length,
    sha256: fakeSha256(attachmentContents[a.id]),
    used_by: notes.filter((n) => n.library_id === a.library_id && parseEmbeds(n.body).includes(a.name)).map(toRef),
  }));

  const deliveries: Delivery[] = [
    {
      id: ID.deliveryCriar,
      client: "vegapunk",
      idempotency_key: "vegapunk-item-0001",
      type: "criar",
      destination: { library_id: ID.secondBrain, folder_id: ID.folderTecSeg, folder_path: "knowledge/TEC_Tecnologia/SEG_Seguranca", area: "TEC", subarea: "SEG" },
      note_id: ID.hostile,
      revision_id: revisionId(ID.hostile, 1),
      revision_number: 1,
      previous_revision_id: null,
      source: { url: "https://example.org/xss", title: "XSS em markdown", kind: "web" }, // ds-allow-url: fonte citada no frontmatter de exemplo
      created_at: t(3600),
    },
    {
      id: ID.deliveryRevisar,
      client: "vegapunk",
      idempotency_key: "vegapunk-item-0002",
      type: "revisar",
      destination: { library_id: ID.secondBrain, folder_id: ID.folderTecDados, folder_path: "knowledge/TEC_Tecnologia/DADOS_Dados", area: "TEC", subarea: "DADOS" },
      note_id: ID.pgvector,
      revision_id: revisionId(ID.pgvector, 2),
      revision_number: 2,
      previous_revision_id: revisionId(ID.pgvector, 1),
      source: { url: "https://www.youtube.com/watch?v=exemplo", title: "pgvector na prática", kind: "video" }, // ds-allow-url: fonte citada no frontmatter de exemplo
      created_at: t(3672),
    },
  ];

  const clients: ApiClient[] = [
    { id: "cli-vegapunk", name: "vegapunk", scopes: ["ler", "publicar"], active: true, created_at: t(3000), last_used_at: t(3672) },
    { id: "cli-athena", name: "athena", scopes: ["ler"], active: true, created_at: t(3001), last_used_at: t(3700) },
    { id: "cli-antigo", name: "antigo", scopes: ["escrever"], active: false, created_at: t(10), last_used_at: null },
  ];

  const libraries: Library[] = [
    { id: ID.secondBrain, slug: "second-brain", name: "Second Brain", description: "Conhecimento importado do Vegapunk", validate_contract: true },
    { id: ID.rascunhos, slug: "rascunhos", name: "Rascunhos", description: "Notas livres, sem validação do CONTRATO", validate_contract: false },
  ];

  return {
    taxonomy: structuredClone(TAXONOMY),
    libraries,
    folders: folders(),
    notes,
    revisions,
    attachments,
    attachmentContents,
    deliveries,
    clients,
  };
}
