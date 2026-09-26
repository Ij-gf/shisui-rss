; 自定义安装目录：在安装器默认初始化完成后强制覆盖为 D:\shisui（用户仍可在向导中修改）
!macro customInit
  StrCpy $INSTDIR "D:\shisui"
!macroend
