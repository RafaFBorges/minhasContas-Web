import { handleGET } from '@/comunication/ApiResthandler'
import { LOG_REQUEST_UPLOAD_TIMEOUT_MS } from '../DataConstants'
import { logger } from './logger'
import { logManager } from './logManager'
import { LogFile, LogUnreadableError, listLogFileNames, readLogFile } from './logReader'
import { MAX_UPLOAD_BYTES, Outcome, PendingLogRequest, answerUrlsOf, outcomeOfStatus, selectLogFiles } from './logRequestRules'

// Responde ao pedido de logs que o suporte fez para este usuário (projeto intra):
//  1. pergunta à API (pelo /api do Next) se há um pedido pendente; a API devolve o endereço do intra e um ticket de poucos minutos;
//  2. lê os logs do período no OPFS;
//  3. fala DIRETO com o intra: envia os arquivos, ou avisa "sem logs" quando a leitura funcionou e não achou nenhum.
// Um pedido recebe uma única resposta. Por isso, se não deu para ler os logs, NÃO se responde nada (nem "sem logs"): o pedido continua
// pendente e a próxima checagem tenta de novo. O 409 do intra (já respondido) conta como enviado: o aviso à API pode demorar cerca de 1 minuto

const ANSWER_LOCK = 'minhascontas-log-request-answer'

// Pedidos que o intra recusou (400/404/413): repetir não muda nada, então não tenta de novo até recarregar a página
const refused = new Set<string>()

async function fetchPending(): Promise<PendingLogRequest | null> {
  // 204 (nenhum pedido) chega como null
  return await handleGET<PendingLogRequest | null>('log-requests/pending')
}

async function send(pending: PendingLogRequest, files: LogFile[]): Promise<Response | null> {
  const noLogs = files.length === 0
  const urls = answerUrlsOf(pending)
  if (urls == null) {
    // O ticket só vai para o endereço deste pedido, em https: qualquer outra coisa é recusada sem enviar nada
    logger.error('logRequest.untrustedUrl', { requestId: pending.requestId })
    return null
  }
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
      signal: AbortSignal.timeout(uploadTimeoutMs(files)),
    })
  } catch (error) {
    // Rede fora, CORS, tempo esgotado: tenta de novo na próxima checagem (o motivo fica no log: sem isto o pedido só "não anda")
    logger.warn('logRequest.sendFailed', { requestId: pending.requestId, files: files.length, error })
    return null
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
  let files: LogFile[]
  try {
    files = await readFiles(pending)
  } catch (error) {
    if (error instanceof LogUnreadableError)
      logger.warn('logRequest.unreadable', { requestId: pending.requestId, reason: error.message })
    else
      logger.error('logRequest.readFailed', { requestId: pending.requestId, error })

    return 'retry'
  }

  const response = await send(pending, files)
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

async function answerPending(): Promise<void> {
  // Se o ticket vencer ou for recusado, pede outro e tenta uma vez mais
  for (let attempt = 0; attempt < 2; attempt++) {
    const pending = await fetchPending()
    if (pending == null || refused.has(pending.requestId))
      return

    const outcome = await answer(pending)
    if (outcome === 'refused')
      refused.add(pending.requestId)
    if (outcome !== 'new-ticket')
      return
  }
}

let running = false

// Chamada pelo app logado, uma vez depois do login e de tempos em tempos. Nunca lança: um erro aqui não pode afetar a tela
export async function answerLogRequests(): Promise<void> {
  if (running || typeof navigator === 'undefined' || typeof navigator.locks?.request !== 'function')
    return

  running = true
  try {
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
