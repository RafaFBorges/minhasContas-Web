import { handleGET } from '@/comunication/ApiResthandler'
import { LOG_REQUEST_UPLOAD_TIMEOUT_MS } from '../DataConstants'
import { logger } from './logger'
import { logManager } from './logManager'
import { LogFile, LogUnreadableError, ReadErrorCode, listLogFileNames, readLogFile } from './logReader'
import { AnswerUrls, MAX_UPLOAD_BYTES, Outcome, PendingLogRequest, answerUrlsOf, outcomeOfReadErrorStatus, outcomeOfStatus, selectLogFiles } from './logRequestRules'

// Responde ao pedido de logs que o suporte fez para este usuário (projeto intra):
//  1. pergunta à API (pelo /api do Next) se há um pedido pendente; a API devolve o endereço do intra e um ticket de poucos minutos;
//  2. lê os logs do período no OPFS;
//  3. fala DIRETO com o intra: envia os arquivos, ou avisa "sem logs" quando a leitura funcionou e não achou nenhum.
// Um pedido recebe uma única resposta. Por isso, se não deu para ler os logs, NÃO se responde ao pedido (nem "sem logs"): ele continua
// pendente e a próxima checagem tenta de novo. O suporte é avisado do motivo por POST .../read-error (só um código, que não conclui o
// pedido), uma vez por pedido e por código nesta sessão (parando também se o intra recusar o aviso de vez, como um intra antigo sem a rota).
// Sem Web Locks não se responde, mas o aviso UNSUPPORTED sai do mesmo jeito. O 409 do intra (já respondido) conta como enviado: o aviso à API pode demorar cerca de 1 minuto

const ANSWER_LOCK = 'minhascontas-log-request-answer'

// Pedidos que o intra recusou (400/404/413): repetir não muda nada, então não tenta de novo até recarregar a página
const refused = new Set<string>()

// Último código de erro de leitura já resolvido com o intra, por pedido (guardado ou recusado de vez): não repete o mesmo aviso a cada
// checagem. O intra guarda só o código do último aviso, então se a causa mudar (ex.: READ_FAILED e depois UNSUPPORTED) o código novo é enviado
const readErrorReported = new Map<string, ReadErrorCode>()

// O aviso roda dentro do lock entre abas: com o intra lento ele não pode segurar esse lock pelo tempo de um envio de arquivos
const READ_ERROR_TIMEOUT_MS = 10_000

// AbortSignal.timeout não existe em Safari antigo e em alguns WebViews: sem ele nenhum envio sairia
function timeoutSignal(ms: number): AbortSignal {
  if (typeof AbortSignal.timeout === 'function')
    return AbortSignal.timeout(ms)

  const controller = new AbortController()
  setTimeout(() => controller.abort(new DOMException('tempo esgotado', 'TimeoutError')), ms)

  return controller.signal
}

async function fetchPending(): Promise<PendingLogRequest | null> {
  // 204 (nenhum pedido) chega como null
  return await handleGET<PendingLogRequest | null>('log-requests/pending')
}

async function send(pending: PendingLogRequest, urls: AnswerUrls, files: LogFile[]): Promise<Response | null> {
  const noLogs = files.length === 0
  const url = noLogs ? urls.noLogs : urls.files

  let body: FormData | undefined
  if (!noLogs) {
    body = new FormData()
    for (const file of files)
      body.append('files', file.content, file.name)
  }

  try {
    // O ticket vai só no cabeçalho, sem cookies (o intra não usa a sessão do site) e nunca para o log
    return await fetch(url, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + pending.ticket },
      body,
      credentials: 'omit',
      cache: 'no-store',
      signal: timeoutSignal(uploadTimeoutMs(files)),
    })
  } catch (error) {
    // Rede fora, CORS, tempo esgotado: tenta de novo na próxima checagem (o motivo fica no log: sem isto o pedido só "não anda")
    logger.warn('logRequest.sendFailed', { requestId: pending.requestId, files: files.length, error })
    return null
  }
}

// O erro com este código já foi resolvido com o intra neste pedido: não se registra no log nem se avisa de novo a cada checagem
function isReadErrorKnown(pending: PendingLogRequest, code: ReadErrorCode): boolean {
  return readErrorReported.get(pending.requestId) === code
}

// Falhas do aviso (intra fora do ar, lento...) vão para o log que pode ser enviado ao suporte: registra só a primeira de cada tipo por
// pedido e código, não a cada checagem
const readErrorProblemsLogged = new Set<string>()

function logReadErrorProblem(pending: PendingLogRequest, code: ReadErrorCode, event: string, data: Record<string, unknown>) {
  const key = `${pending.requestId}:${code}:${event}:${String(data.status ?? '')}`
  if (readErrorProblemsLogged.has(key))
    return

  readErrorProblemsLogged.add(key)
  logger.warn(event, { requestId: pending.requestId, ...data })
}

// Avisa o intra de que a leitura dos logs falhou. Nunca lança nem decide nada sobre o pedido: se o aviso não chegar, ele continua pendente do
// mesmo jeito e a próxima checagem tenta de novo. O ticket vai só no cabeçalho, como no envio.
// Devolve 'new-ticket' quando o intra recusou o ticket (401/403), para quem chama pedir outro; nos outros casos o valor não importa
async function reportReadError(pending: PendingLogRequest, code: ReadErrorCode): Promise<Outcome> {
  if (isReadErrorKnown(pending, code))
    return 'done'

  const urls = answerUrlsOf(pending)
  if (urls == null) {
    // Registra que já foi resolvido (sem enviar nada) para o erro não se repetir a cada checagem
    logger.error('logRequest.untrustedUrl', { requestId: pending.requestId })
    readErrorReported.set(pending.requestId, code)

    return 'refused'
  }

  try {
    const response = await fetch(urls.readError, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + pending.ticket, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
      credentials: 'omit',
      cache: 'no-store',
      signal: timeoutSignal(READ_ERROR_TIMEOUT_MS),
    })
    const outcome = outcomeOfReadErrorStatus(response.status)
    if (outcome === 'done' || outcome === 'refused')
      readErrorReported.set(pending.requestId, code)
    if (outcome !== 'done')
      logReadErrorProblem(pending, code, 'logRequest.readErrorNotAccepted', { status: response.status, outcome })

    return outcome
  } catch (error) {
    logReadErrorProblem(pending, code, 'logRequest.readErrorNotSent', { error })

    return 'retry'
  }
}

// Tempo mínimo mais 1 s a cada 50 KB (cerca de 50 KB/s de conexão), no máximo 10 minutos
function uploadTimeoutMs(files: LogFile[]) {
  const bytes = files.reduce((total, file) => total + file.content.size, 0)

  return Math.min(LOG_REQUEST_UPLOAD_TIMEOUT_MS + Math.ceil(bytes / 51200) * 1000, 10 * 60 * 1000)
}

async function readFiles(pending: PendingLogRequest): Promise<LogFile[]> {
  const names = selectLogFiles(await listLogFileNames(), pending.from, pending.to)
  const files: LogFile[] = []
  let total = 0
  for (const name of names) {
    const file = await readLogFile(name)
    // Arquivo vazio não conta: o intra não o guarda e um envio só de vazios é recusado
    if (file.content.size === 0)
      continue

    // Passou do teto: os mais recentes já estão na lista e os mais antigos ficam de fora
    if (total + file.content.size > MAX_UPLOAD_BYTES) {
      logger.warn('logRequest.truncated', { requestId: pending.requestId, kept: files.length, skipped: names.length - files.length })
      break
    }

    total += file.content.size
    files.push(file)
  }

  return files
}

async function answer(pending: PendingLogRequest): Promise<Outcome> {
  const urls = answerUrlsOf(pending)
  if (urls == null) {
    // O ticket só vai para o endereço deste pedido, em https: qualquer outra coisa é recusada sem ler nem enviar nada, e não se tenta de novo
    logger.error('logRequest.untrustedUrl', { requestId: pending.requestId })
    return 'refused'
  }

  let files: LogFile[]
  try {
    files = await readFiles(pending)
  } catch (error) {
    const code: ReadErrorCode = error instanceof LogUnreadableError ? error.code : 'READ_FAILED'
    // Só a primeira vez entra no log (que vai para o OPFS e pode ser enviado): o mesmo erro a cada checagem só o encheria
    if (!isReadErrorKnown(pending, code)) {
      if (error instanceof LogUnreadableError)
        logger.warn('logRequest.unreadable', { requestId: pending.requestId, reason: error.message })
      else
        logger.error('logRequest.readFailed', { requestId: pending.requestId, error })
    }

    // O pedido segue pendente; só um ticket recusado muda o caminho (pede outro e tenta uma vez mais)
    return await reportReadError(pending, code) === 'new-ticket' ? 'new-ticket' : 'retry'
  }

  const response = await send(pending, urls, files)
  if (response == null)
    return 'retry'

  const outcome = outcomeOfStatus(response.status)
  logger.info('logRequest.answered', {
    requestId: pending.requestId,
    kind: files.length === 0 ? 'no-logs' : 'files',
    files: files.length,
    status: response.status,
    outcome,
  })

  return outcome
}

async function answerPending(handle: (pending: PendingLogRequest) => Promise<Outcome> = answer): Promise<void> {
  // Se o ticket vencer ou for recusado, pede outro e tenta uma vez mais
  for (let attempt = 0; attempt < 2; attempt++) {
    const pending = await fetchPending()
    if (pending == null || refused.has(pending.requestId))
      return

    const outcome = await handle(pending)
    if (outcome === 'refused')
      refused.add(pending.requestId)
    if (outcome !== 'new-ticket')
      return
  }
}

// Sem Web Locks não dá para responder (duas abas mandariam o mesmo pedido), mas dá para avisar o motivo: o aviso não conclui nada e é
// seguro repetir. Sem isto o suporte nunca saberia que o navegador é o problema
// Um 'refused' daqui põe o pedido inteiro no set refused, embora a recusa fosse só do aviso. É intencional: sem Web Locks este navegador não
// poderia responder ao pedido de qualquer jeito (com locks, o mesmo caso volta como 'retry' e não grava nada).
// (Sem Web Locks cada checagem ainda consulta o pedido pendente, mesmo com o aviso já resolvido: é uma chamada barata e esse navegador é raro)
async function reportUnsupported(pending: PendingLogRequest): Promise<Outcome> {
  if (!isReadErrorKnown(pending, 'UNSUPPORTED'))
    logger.warn('logRequest.unreadable', { requestId: pending.requestId, reason: 'Web Locks indisponível' })

  return await reportReadError(pending, 'UNSUPPORTED')
}

let running = false

// Chamada pelo app logado, uma vez depois do login e de tempos em tempos. Nunca lança: um erro aqui não pode afetar a tela
export async function answerLogRequests(): Promise<void> {
  if (running || typeof navigator === 'undefined')
    return

  running = true
  try {
    if (typeof navigator.locks?.request !== 'function') {
      await answerPending(reportUnsupported)
      return
    }

    // Uma aba por vez (as outras esperam a próxima checagem): sem isto duas abas mandariam o mesmo pedido
    await navigator.locks.request(ANSWER_LOCK, { ifAvailable: true }, async (lock) => {
      if (lock == null)
        return

      // O que ainda está na fila de gravação entra no envio
      await logManager.flush()
      await answerPending()
    })
  } catch (error) {
    // 401 da sessão já dispara o encerramento da sessão em ApiResthandler. O resto vai para o log em warn (debug não grava em produção):
    // da API só o status, que é o que ajuda, e não o corpo
    const status = typeof error === 'object' && error != null && 'status' in error ? (error as { status: unknown }).status : undefined
    logger.warn('logRequest.checkFailed', { status, error: status === undefined ? error : undefined })
  } finally {
    running = false
  }
}
