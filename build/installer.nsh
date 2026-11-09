; TVBox Win — 安装/升级/卸载数据保护
;
; electron-builder 的升级流程会先运行旧版卸载器，其默认脚本执行
; RMDir /r $INSTDIR（递归清空安装目录）——data/（网盘 Cookie、站源开关、
; localStorage profile、缓存）会全部丢失。实测确认：v1.5.5 及更早版本
; 覆盖安装即清空数据。
;
; 三层防护：
;   1. customInit（新安装器最早期，旧版卸载器运行之前）：
;      从注册表读旧安装目录，把 data 移到同级 TVBoxWin-Data 备份
;      —— 保护"从任意旧版本升级"的场景（旧卸载器无钩子也能保住）
;   2. customUnInstall（本版及以后版本的卸载器，删除文件之前）：
;      同样先把 data 移到同级备份 —— 卸载也保留数据
;   3. customInstall（新文件解压完成后）：
;      把备份恢复回 $INSTDIR\data —— 完成原地升级；
;      换目录升级时备份落在旧目录旁而非新目录旁，用 customInit 写进
;      注册表的旧目录位置找回来（实测 1.5.16 升级装进子目录后数据搁浅）
;
; 全新安装（无旧版本）不会清空目标目录，data 天然安全，无需处理。

!macro TVBOX_BACKUP_DATA DIR
  ${If} ${FileExists} "${DIR}\data"
    ${If} ${FileExists} "${DIR}\..\TVBoxWin-Data"
      RMDir /r "${DIR}\..\TVBoxWin-Data"
    ${EndIf}
    Rename "${DIR}\data" "${DIR}\..\TVBoxWin-Data"
  ${EndIf}
!macroend

!macro TVBOX_RESTORE_DATA BACKUP_DIR
  ${If} ${FileExists} "${BACKUP_DIR}"
    ${IfNot} ${FileExists} "$INSTDIR\data"
      Rename "${BACKUP_DIR}" "$INSTDIR\data"
    ${EndIf}
  ${EndIf}
!macroend

!macro customInit
  Push $R9
  ReadRegStr $R9 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${If} $R9 == ""
    ReadRegStr $R9 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${EndIf}
  ${If} $R9 != ""
    !insertmacro TVBOX_BACKUP_DATA "$R9"
    ; 记下旧安装目录：换目录升级时备份在旧目录旁，customInstall 要能找回
    WriteRegStr HKCU "${INSTALL_REGISTRY_KEY}" "TvboxOldDataDir" "$R9"
  ${EndIf}
  Pop $R9
!macroend

!macro customUnInstall
  !insertmacro TVBOX_BACKUP_DATA "$INSTDIR"
!macroend

!macro customInstall
  Push $R9
  Push $R0
  ; 优先新目录同级（原地升级）
  ${IfNot} ${FileExists} "$INSTDIR\data"
    !insertmacro TVBOX_RESTORE_DATA "$INSTDIR\..\TVBoxWin-Data"
  ${EndIf}
  ; 仍无 data：从 customInit 记录的旧目录同级找回（换目录升级）
  ${IfNot} ${FileExists} "$INSTDIR\data"
    ReadRegStr $R9 HKCU "${INSTALL_REGISTRY_KEY}" "TvboxOldDataDir"
    ReadRegStr $R0 HKLM "${INSTALL_REGISTRY_KEY}" "TvboxOldDataDir"
    ${If} $R9 == ""
    ${AndIf} $R0 != ""
      StrCpy $R9 "$R0"
    ${EndIf}
    ${If} $R9 != ""
      !insertmacro TVBOX_RESTORE_DATA "$R9\..\TVBoxWin-Data"
      DeleteRegValue HKCU "${INSTALL_REGISTRY_KEY}" "TvboxOldDataDir"
      DeleteRegValue HKLM "${INSTALL_REGISTRY_KEY}" "TvboxOldDataDir"
    ${EndIf}
  ${EndIf}
  Pop $R0
  Pop $R9
!macroend
