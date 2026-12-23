import { LOG_DIR, LOG_MAX_FILE_BYTES } from '../DataConstants'
import { LOG_FILE_REGEX, lockName } from './logShared'

interface IterableDirectory {
  entries(): AsyncIterable<[string, FileSystemHandle]>
}

export interface LogFile {
  name: string
  content: Blob
}

// Por que não deu para ler os logs. É o código que o intra aceita em POST /requests/{id}/read-error (lista fechada, sem texto livre)
export type ReadErrorCode = 'UNSUPPORTED' | 'READ_FAILED'

// Não deu para ler os logs (navegador sem OPFS, erro de leitura...). NÃO é "sem logs": quem recebe isto não responde ao pedido
export class LogUnreadableError extends Error {
  constructor(message: string, readonly code: ReadErrorCode = 'READ_FAILED') {
    super(message)
  }
}

function isSupported() {
  return typeof navigator !== 'undefined'
    && typeof navigator.storage?.getDirectory === 'function'
    && typeof navigator.locks?.request === 'function'
}

// O navegador recusa o OPFS (modo privado, armazenamento bloqueado, contexto inseguro): é limite do navegador, não falha de leitura
const BROWSER_LIMIT_ERRORS = new Set(['SecurityError', 'NotSupportedError', 'NotAllowedError'])

// Pasta de logs. Só "ainda não existe" vale como "nenhum log": qualquer outra falha sobe
async function openLogDir(): Promise<FileSystemDirectoryHandle | null> {
  let root: FileSystemDirectoryHandle
  try {
    root = await navigator.storage.getDirectory()
  } catch (error) {
    if (error instanceof DOMException && BROWSER_LIMIT_ERRORS.has(error.name))
      throw new LogUnreadableError('o navegador não deu acesso ao OPFS: ' + error.name, 'UNSUPPORTED')

    throw error
  }

  try {
    return await root.getDirectoryHandle(LOG_DIR)
  } catch (error) {
    if (error instanceof DOMException && error.name === 'NotFoundError')
      return null

    throw error
  }
}

export async function listLogFileNames(): Promise<string[]> {
  if (!isSupported())
    throw new LogUnreadableError('OPFS ou Web Locks indisponíveis', 'UNSUPPORTED')

  try {
    const dir = await openLogDir()
    if (dir == null)
      return []

    const names: string[] = []
    for await (const [name] of (dir as unknown as IterableDirectory).entries())
      if (LOG_FILE_REGEX.test(name))
        names.push(name)

    return names
  } catch (error) {
    throw error instanceof LogUnreadableError ? error : new LogUnreadableError('falha ao listar os logs: ' + String(error))
  }
}

// Lê o arquivo inteiro para a memória, com o mesmo lock do worker que grava (nunca no meio de um lote). Copiar é de propósito:
// um File do OPFS é uma janela viva do arquivo, e o worker voltaria a escrever nele durante o envio. O teto de 5 MB por arquivo é o do intra
// (o worker pode passar dele em uma linha de aviso, que aqui fica de fora)
export async function readLogFile(name: string): Promise<LogFile> {
  const match = LOG_FILE_REGEX.exec(name)
  if (!isSupported())
    throw new LogUnreadableError('OPFS ou Web Locks indisponíveis', 'UNSUPPORTED')
  if (match == null)
    throw new LogUnreadableError('arquivo de log inválido: ' + name)

  try {
    const dir = await openLogDir()
    if (dir == null)
      throw new LogUnreadableError('a pasta de logs sumiu')

    return await navigator.locks.request(lockName(match[1]), async () => {
      const handle = await dir.getFileHandle(name)
      const file = await handle.getFile()
      const bytes = await file.slice(0, LOG_MAX_FILE_BYTES).arrayBuffer()

      return { name, content: new Blob([bytes], { type: 'text/plain' }) }
    })
  } catch (error) {
    throw error instanceof LogUnreadableError ? error : new LogUnreadableError('falha ao ler ' + name + ': ' + String(error))
  }
}
