"use client"

import { useEffect } from 'react'

import { answerLogRequests } from '../log/logRequestResponder'
import { LOG_REQUEST_CHECK_INTERVAL_MS, LOG_REQUEST_FIRST_CHECK_MS } from '../DataConstants'

// Enquanto há sessão: confere se o suporte pediu logs. Uma vez logo depois do login, depois a cada intervalo (só com a aba visível)
// e quando a aba volta a ficar visível depois de muito tempo escondida
export function useLogRequestResponder(hasSession: boolean) {
  useEffect(() => {
    if (!hasSession)
      return

    // A primeira checagem é a do timeout abaixo: não conta como "nunca checou" para o visibilitychange
    let lastCheck = Date.now()
    const check = () => {
      lastCheck = Date.now()
      void answerLogRequests()
    }

    const first = setTimeout(check, LOG_REQUEST_FIRST_CHECK_MS)
    const interval = setInterval(() => {
      if (document.visibilityState === 'visible')
        check()
    }, LOG_REQUEST_CHECK_INTERVAL_MS)
    const onVisible = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastCheck >= LOG_REQUEST_CHECK_INTERVAL_MS)
        check()
    }
    document.addEventListener('visibilitychange', onVisible)

    return () => {
      clearTimeout(first)
      clearInterval(interval)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [hasSession])
}
