import crypto from "node:crypto";

const models = new Map();
const debates = [];
const MAX_DEBATES = 30;
const ROLE_GUIDANCE = {
  "Investigador": "Investiga premissas, evidências, lacunas e factos verificáveis.",
  "Crítico": "Procura falhas lógicas, riscos, custos ocultos e contra-argumentos.",
  "Engenheiro": "Avalia arquitetura, implementação, segurança, manutenção e viabilidade técnica.",
  "Estrategista": "Avalia impacto, prioridades, sustentabilidade e valor para o negócio.",
  "Generalista": "Analisa o problema de forma equilibrada e propõe soluções práticas."
};

function safeBaseUrl(value) {
  const url = new URL(String(value || "").trim());
  if (url.protocol !== "https:") throw new Error("O endereço do provedor deve usar HTTPS.");
  if (url.username || url.password || url.search || url.hash) throw new Error("Não inclua credenciais, parâmetros ou fragmentos no endereço.");
  const host = url.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host === "127.0.0.1" || host.startsWith("10.") || host.startsWith("192.168.") || host.startsWith("172.16.")) {
    throw new Error("Endereços locais não são acessíveis pelo servidor publicado.");
  }
  return url.toString().replace(/\/$/, "");
}

function configuredModels() {
  const items = [...models.values()];
  const openRouterKey = String(process.env.OPENROUTER_API_KEY || "").trim();
  if (openRouterKey) {
    items.push({
      id: "openrouter-muse-ember-1-1",
      name: "Meta Muse Ember 1.1",
      model: "meta/muse-ember-1.1:free",
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: openRouterKey,
      role: "Engenheiro",
      provider: "OpenRouter",
      builtIn: true
    });
  }
  return items;
}

export function listDebateModels() {
  return configuredModels().map(({ apiKey, ...item }) => ({ ...item, keyConfigured: Boolean(apiKey) }));
}

export function addDebateModel(input) {
  const name = String(input?.name || "").trim();
  const model = String(input?.model || "").trim();
  const baseUrl = safeBaseUrl(input?.baseUrl);
  const apiKey = String(input?.apiKey || "").trim();
  const role = ROLE_GUIDANCE[input?.role] ? input.role : "Generalista";
  if (name.length < 2 || name.length > 60) throw new Error("O nome do modelo deve ter entre 2 e 60 caracteres.");
  if (!model || model.length > 160) throw new Error("Indica o identificador exato do modelo.");
  if (!apiKey) throw new Error("É necessária uma chave API do provedor. Não partilhes essa chave no chat.");
  const id = crypto.randomUUID();
  models.set(id, { id, name, model, baseUrl, apiKey, role, createdAt: new Date().toISOString() });
  return listDebateModels().find(item => item.id === id);
}

export function removeDebateModel(id) {
  return models.delete(id);
}

async function askModel(model, messages, temperature = 0.4) {
  const endpoint = model.baseUrl.endsWith("/chat/completions")
    ? model.baseUrl
    : model.baseUrl + (model.baseUrl.endsWith("/v1") ? "/chat/completions" : "/v1/chat/completions");
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + model.apiKey },
    body: JSON.stringify({ model: model.model, messages, temperature, max_tokens: 1100 }),
    signal: AbortSignal.timeout(65000)
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body?.error?.message || body?.message || ("Provedor respondeu HTTP " + response.status));
  const answer = body?.choices?.[0]?.message?.content;
  if (typeof answer !== "string" || !answer.trim()) throw new Error("O modelo devolveu uma resposta vazia.");
  return answer.trim();
}

export async function runDebate({ prompt, rounds = 2, chairmanId = null }) {
  const question = String(prompt || "").trim();
  if (question.length < 8 || question.length > 12000) throw new Error("A missão deve ter entre 8 e 12.000 caracteres.");
  const selected = configuredModels();
  if (selected.length < 2) throw new Error("Adiciona pelo menos dois modelos antes de iniciar um debate.");
  const roundCount = Math.min(3, Math.max(1, Number(rounds) || 2));
  const chairman = selected.find(m => m.id === chairmanId) || selected[0];
  const transcript = [];
  const errors = [];
  const runId = crypto.randomUUID();
  const startedAt = new Date().toISOString();

  const opening = await Promise.allSettled(selected.map(async model => ({
    modelId: model.id, modelName: model.name, role: model.role,
    answer: await askModel(model, [
      { role: "system", content: "És membro do Bbr AI Council. Perspetiva: " + model.role + ". " + (ROLE_GUIDANCE[model.role] || "") + " Responde em português claro. Distingue factos, hipóteses e incertezas. Não inventes fontes." },
      { role: "user", content: "MISSÃO DO CONSELHO:\n" + question + "\n\nApresenta a tua análise inicial, proposta, razões, riscos e pontos que precisam de verificação." }
    ])
  })));
  let current = opening.flatMap((item, index) => {
    if (item.status === "fulfilled") return [item.value];
    errors.push({ model: selected[index].name, stage: "abertura", error: item.reason?.message || "Falha desconhecida" });
    return [];
  });
  transcript.push({ round: 0, label: "Propostas iniciais", responses: current });
  if (current.length < 2) throw new Error("Menos de dois modelos responderam. Verifica as chaves, os modelos e os limites dos provedores.");

  for (let round = 1; round <= roundCount; round++) {
    const previous = current;
    const revised = await Promise.allSettled(selected.map(async model => {
      const otherViews = previous.filter(item => item.modelId !== model.id)
        .map(item => "MEMBRO " + item.modelName + " (" + item.role + "):\n" + item.answer).join("\n\n---\n\n");
      return {
        modelId: model.id, modelName: model.name, role: model.role,
        answer: await askModel(model, [
          { role: "system", content: "És membro do Bbr AI Council na ronda " + round + ". Perspetiva: " + model.role + ". " + (ROLE_GUIDANCE[model.role] || "") + " Sê intelectualmente honesto: aponta erros concretos, reconhece argumentos válidos e revê a tua posição quando necessário. Responde em português." },
          { role: "user", content: "MISSÃO:\n" + question + "\n\nRESPOSTAS ANÓNIMAS DOS OUTROS MEMBROS:\n" + otherViews + "\n\nCritica as ideias, responde às objeções e apresenta a tua versão revista. Identifica explicitamente em que concordas e discordas." }
        ])
      };
    }));
    current = revised.flatMap((item, index) => {
      if (item.status === "fulfilled") return [item.value];
      errors.push({ model: selected[index].name, stage: "ronda " + round, error: item.reason?.message || "Falha desconhecida" });
      return [];
    });
    transcript.push({ round, label: "Crítica e revisão " + round, responses: current });
    if (current.length < 2) break;
  }

  const finalContext = transcript.map(stage => "RONDA " + stage.round + " — " + stage.label + "\n" +
    stage.responses.map(item => item.modelName + " [" + item.role + "]:\n" + item.answer).join("\n\n")).join("\n\n====================\n\n");
  let synthesis = "";
  try {
    synthesis = await askModel(chairman, [
      { role: "system", content: "És o presidente e relator imparcial do Bbr AI Council. Não fabriques consenso. Se houver divergências, apresenta-as. Se faltarem provas, diz isso. Produz uma decisão executiva em português com: conclusão, pontos de consenso, divergências, riscos, perguntas em aberto e próximos passos." },
      { role: "user", content: "MISSÃO ORIGINAL:\n" + question + "\n\nTRANSCRIÇÃO DO DEBATE:\n" + finalContext + "\n\nRedige o relatório final do conselho." }
    ], 0.2);
  } catch (error) {
    errors.push({ model: chairman.name, stage: "síntese final", error: error.message });
    synthesis = "A síntese automática falhou. Consulta as respostas e divergências registadas nas rondas.";
  }

  const result = { id: runId, prompt: question, chairman: chairman.name, rounds: transcript, synthesis, errors, participantCount: selected.length, respondingModels: [...new Set(transcript.flatMap(r => r.responses.map(x => x.modelId)))].length, startedAt, completedAt: new Date().toISOString() };
  debates.unshift(result);
  if (debates.length > MAX_DEBATES) debates.length = MAX_DEBATES;
  return result;
}

export function listDebates() {
  return debates.map(({ rounds, ...item }) => ({ ...item, roundCount: rounds.length }));
}
