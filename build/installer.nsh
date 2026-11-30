!macro customInit
  ; Limpa a chave residual de desinstalacao da versao 0.1.0 gerada pelo antigo appId (com.baggute.relay)
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\2306725d-7e3a-5b48-ba01-917f8a9aad1c"
  DeleteRegKey HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\2306725d-7e3a-5b48-ba01-917f8a9aad1c"
!macroend
