import { LOG_FILE_REGEX } from './logShared'

// Regras puras (sem navegador) do envio de logs pedido pelo suporte. O servidor (intra) confere de novo tudo isto

// O que GET /log-requests/pending devolve. O ticket vale poucos minutos e só para este pedido
export interface PendingLogRequest {
  requestId: string
  from: string
  to: string
  expiresAt: string
  uploadUrl: string
  ticket: string
  ticketExpiresAt: string
}

// O arquivo do dia é gravado na data local e o período do pedido é em UTC: o intra aceita 1 dia de folga de cada lado
export const DATE_TOLERANCE_DAYS = 1
// Limite do intra por envio (30 dias de log + 1)
export const MAX_UPLOAD_FILES = 31

export function shiftDate(date: string, days: number): string {
  const [year, month, day] = date.split('-').map(Number)

  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10)
}

// Teto do total enviado numa resposta: um celular com pouca memória e conexão lenta não completaria 31 × 5 MB. Passando disso, vão só os
// arquivos mais recentes (os dias mais antigos ficam de fora)
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024

// Nomes de arquivo de log dentro do período do pedido (com a folga), os mais recentes primeiro, no máximo MAX_UPLOAD_FILES.
// Um pedido de 30 dias com a folga tem até 32 candidatos: o corte em 31 (o limite do intra) deixa de fora o mais antigo
export function selectLogFiles(names: string[], from: string, to: string): string[] {
  const earliest = shiftDate(from, -DATE_TOLERANCE_DAYS)
  const latest = shiftDate(to, DATE_TOLERANCE_DAYS)

  return names
    .filter((name) => {
      const match = LOG_FILE_REGEX.exec(name)

      return match != null && earliest <= match[1] && match[1] <= latest
    })
    .sort()
    .reverse()
    .slice(0, MAX_UPLOAD_FILES)
}

// Endereços de resposta do pedido, conferidos antes de mandar o ticket para lá: o uploadUrl vem da API, mas o ticket é uma credencial e só
// pode ir para o endereço de ESTE pedido (.../requests/{id}/files) em https (http só para a própria máquina, em desenvolvimento).
// LIMITE CONHECIDO: o host não é conferido (vem da API). Uma API comprometida poderia mandar o ticket e os logs a outro servidor; travar o destino
// numa origem do intra vinda de configuração do Web fica para o deploy do intra (ver o backlog).
// O pedido sem logs e o aviso de erro de leitura têm rota própria, ao lado da de envio: .../requests/{id}/files -> .../requests/{id}/no-logs
// e .../requests/{id}/read-error
export interface AnswerUrls {
  files: string
  noLogs: string
  readError: string
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

export function answerUrlsOf(pending: Pick<PendingLogRequest, 'requestId' | 'uploadUrl'>): AnswerUrls | null {
  try {
    const url = new URL(pending.uploadUrl)
    const secure = url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname))
    const suffix = `/requests/${pending.requestId}/files`
    if (!secure || url.username !== '' || url.password !== '' || !url.pathname.endsWith(suffix))
      return null

    url.search = ''
    url.hash = ''
    const files = url.toString()
    const base = url.pathname.slice(0, -'/files'.length)
    url.pathname = base + '/no-logs'
    const noLogs = url.toString()
    url.pathname = base + '/read-error'

    return { files, noLogs, readError: url.toString() }
  } catch {
    return null
  }
}

// Como reagir à resposta do intra
//  - done: o pedido está respondido (201), já tinha resposta (409) ou venceu (410): não há mais o que fazer
//  - new-ticket: ticket vencido ou recusado (401/403): pede outro à API e tenta de novo uma vez
//  - refused: o intra recusou o conteúdo ou o pedido (400, 404, 413): repetir não muda nada, então não tenta de novo nesta sessão
//  - retry: falha de rede ou do servidor (5xx, 408, 429...): tenta de novo na próxima checagem, com ticket novo
//  - o aviso de erro de leitura (read-error) usa as mesmas regras: ver outcomeOfReadErrorStatus
export type Outcome = 'done' | 'new-ticket' | 'refused' | 'retry'

export function outcomeOfStatus(status: number): Outcome {
  if (status === 201 || status === 409 || status === 410)
    return 'done'
  if (status === 401 || status === 403)
    return 'new-ticket'
  if (status === 400 || status === 404 || status === 413)
    return 'refused'

  return 'retry'
}

// Resposta do intra ao aviso de erro de leitura. É igual à do envio, só que o sucesso é 204 (e não 201):
//  - done: o intra guardou o aviso (204) ou o pedido já não precisa dele (409 já respondido, 410 vencido)
//  - refused: o intra recusou o aviso (400, 404, 413; 404 é, por exemplo, um intra antigo sem a rota): repetir não muda nada
//  - new-ticket / retry: ticket recusado, falha de rede ou do servidor: o aviso pode ser tentado de novo
// Em done e refused o aviso não é repetido a cada checagem
export function outcomeOfReadErrorStatus(status: number): Outcome {
  return status === 204 ? 'done' : outcomeOfStatus(status)
}
