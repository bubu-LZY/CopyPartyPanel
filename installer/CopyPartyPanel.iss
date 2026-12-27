; Inno Setup script for CopyParty 面板 (copyparty Windows tray + web panel)
; Build: "C:\Program Files\Inno Setup 7\ISCC.exe" installer\CopyPartyPanel.iss

#define MyAppName "CopyParty 面板"
#define MyAppVersion "1.0.0"
#define MyAppPublisher "CopyParty Panel"
#define MyAppExeName "CopyPartyPanel.exe"
#define MyAppId "{{8E2D6F1C-3B5A-4C7E-9D1F-2A6B8C4E0F73}"
#define FirewallRule "CopyParty Panel (copyparty.exe)"
#define SmbFirewallRule "CopyParty Panel (SMB 445)"
#define McpFirewallRule "CopyParty Panel (MCP)"
#define AutostartTask "CopyPartyPanel"
#define AutostartValue "CopyPartyPanel"

[Setup]
AppId={#MyAppId}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppVerName={#MyAppName} {#MyAppVersion}
AppPublisher={#MyAppPublisher}
AppPublisherURL=https://github.com/9001/copyparty
AppSupportURL=https://github.com/9001/copyparty
DefaultDirName={autopf}\CopyPartyPanel
DefaultGroupName={#MyAppName}
DisableProgramGroupPage=yes
DisableWelcomePage=no
AllowNoIcons=yes
PrivilegesRequired=admin
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
OutputDir=..\dist
OutputBaseFilename=CopyPartyPanel-Setup-{#MyAppVersion}
SetupIconFile=..\assets\app.ico
UninstallDisplayIcon={app}\{#MyAppExeName}
UninstallDisplayName={#MyAppName}
WizardStyle=modern
WizardImageFile=wizard_side.bmp
WizardSmallImageFile=wizard_small.bmp
Compression=lzma2/max
SolidCompression=yes
LZMANumBlockThreads=4
CloseApplications=yes
RestartApplications=no
UsedUserAreasWarning=no
SetupLogging=yes
VersionInfoVersion=1.0.0.0
VersionInfoCompany={#MyAppPublisher}
VersionInfoDescription={#MyAppName} 安装程序
VersionInfoProductName={#MyAppName}
VersionInfoProductVersion={#MyAppVersion}

[Languages]
Name: "chinesesimplified"; MessagesFile: "compiler:Languages\ChineseSimplified.isl"

[Tasks]
Name: "autostart"; Description: "登录 Windows 后在系统托盘自动运行（推荐）"; GroupDescription: "启动选项：";
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked
Name: "winfsp"; Description: "安装 WinFsp 磁盘挂载驱动（用于将远程目录挂载为盘符）"; GroupDescription: "可选组件："; Flags: checkedonce

[Files]
Source: "..\dist\CopyPartyPanel\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; Comment: "启动托盘程序并打开管理面板"
Name: "{group}\打开管理面板"; Filename: "{app}\{#MyAppExeName}"; Comment: "打开本机管理面板"
Name: "{group}\卸载 {#MyAppName}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; Tasks: desktopicon

[Run]
; 不带 runasoriginaluser：安装程序以管理员身份启动，因此默认也是以管理员身份拉起面板（SMB / 防火墙免再次提权）
Filename: "{app}\{#MyAppExeName}"; Description: "{cm:LaunchProgram,{#MyAppName}}"; Flags: nowait postinstall skipifsilent

[Code]
var
  RemoveUserData: Boolean;

function ExecHidden(const Exe, Params: String): Integer;
var
  Code: Integer;
begin
  Exec(Exe, Params, '', SW_HIDE, ewWaitUntilTerminated, Code);
  Result := Code;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  ExePath: String;
begin
  // 升级安装：先让正在运行的旧版本优雅退出，避免覆盖文件被占用
  ExePath := ExpandConstant('{app}\{#MyAppExeName}');
  if FileExists(ExePath) then
  begin
    ExecHidden(ExePath, '--shutdown --wait');
    Sleep(500);
    ExecHidden(ExpandConstant('{sys}\taskkill.exe'), '/F /IM {#MyAppExeName}');
    Sleep(200);
  end;
  Result := '';
end;

procedure InstallFirewallRules;
var
  Netsh: String;
begin
  Netsh := ExpandConstant('{sys}\netsh.exe');
  // copyparty.exe（HTTP / HTTPS / WebDAV / FTP / TFTP）：先删后加，保证规则指向本次安装目录
  ExecHidden(Netsh, 'advfirewall firewall delete rule name="{#FirewallRule}"');
  ExecHidden(Netsh, 'advfirewall firewall add rule name="{#FirewallRule}" dir=in action=allow program="' + ExpandConstant('{app}\copyparty.exe') + '" enable=yes profile=any');
  // Windows 原生 SMB：固定 TCP 445，所有配置文件（含组网虚拟网卡）放行
  ExecHidden(Netsh, 'advfirewall firewall delete rule name="{#SmbFirewallRule}"');
  ExecHidden(Netsh, 'advfirewall firewall add rule name="{#SmbFirewallRule}" dir=in action=allow protocol=TCP localport=445 enable=yes profile=any');
end;

procedure InstallAutostart;
var
  Schtasks, ExePath: String;
  Code: Integer;
begin
  ExePath := ExpandConstant('{app}\{#MyAppExeName}');
  Schtasks := ExpandConstant('{sys}\schtasks.exe');
  // 优先创建「登录时以最高权限运行」的登录计划任务：开机自启无需再弹 UAC。
  // 个别被策略限制的环境下回退为经典 HKCU Run 值（启动时会请求 UAC）。
  Code := ExecHidden(Schtasks, '/Create /TN "{#AutostartTask}" /TR "\"' + ExePath + '\" --autostart" /SC ONLOGON /RL HIGHEST /F');
  if Code = 0 then
    RegDeleteValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Run', '{#AutostartValue}')
  else
    RegWriteStringValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Run', '{#AutostartValue}', '"' + ExePath + '" --autostart');
end;

function WinFspInstalled: Boolean;
begin
  Result := FileExists(ExpandConstant('{commonpf32}\WinFsp\bin\winfsp-x64.dll')) or
            FileExists(ExpandConstant('{commonpf}\WinFsp\bin\winfsp-x64.dll'));
end;

procedure InstallWinFsp;
var
  Msi, LogFile: String;
begin
  if not WizardIsTaskSelected('winfsp') then exit;
  if WinFspInstalled then exit;
  Msi := ExpandConstant('{app}\vendor\winfsp\winfsp-2.2.26323.msi');
  if not FileExists(Msi) then exit;
  LogFile := ExpandConstant('{tmp}\winfsp-install.log');
  ExecHidden(ExpandConstant('{sys}\msiexec.exe'),
    '/i "' + Msi + '" /qn /norestart /l*v "' + LogFile + '"');
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssPostInstall then
  begin
    InstallFirewallRules;
    InstallWinFsp;
    if WizardIsTaskSelected('autostart') then
      InstallAutostart;
  end;
end;

function InitializeUninstall(): Boolean;
var
  ExePath, Netsh: String;
begin
  ExePath := ExpandConstant('{app}\{#MyAppExeName}');
  if FileExists(ExePath) then
  begin
    // 优雅退出：托盘进程会顺带移除 SMB 共享并回滚匿名访问策略
    ExecHidden(ExePath, '--shutdown --wait');
    Sleep(500);
  end;
  // 兜底：托盘进程被强制结束时，它创建的 Job 会连带结束 copyparty 子进程
  ExecHidden(ExpandConstant('{sys}\taskkill.exe'), '/F /IM {#MyAppExeName}');
  // 兜底清理 SMB 共享与匿名访问策略：即使上次是强杀 / 直接删文件，也能把系统策略还原
  if FileExists(ExePath) then
  begin
    ExecHidden(ExePath, '--cleanup');
  end;
  // 清理面板窗口的临时数据（内嵌 WebView2 窗口 / 回退浏览器配置，均为可再生的缓存）
  DelTree(ExpandConstant('{localappdata}\CopyPartyPanel\ui'), True, True, True);

  Netsh := ExpandConstant('{sys}\netsh.exe');
  ExecHidden(Netsh, 'advfirewall firewall delete rule name="{#FirewallRule}"');
  ExecHidden(Netsh, 'advfirewall firewall delete rule name="{#SmbFirewallRule}"');
  ExecHidden(Netsh, 'advfirewall firewall delete rule name="{#McpFirewallRule}"');

  // 清理开机自启动（计划任务 + 旧版 HKCU Run 值）
  ExecHidden(ExpandConstant('{sys}\schtasks.exe'), '/Delete /TN "{#AutostartTask}" /F');
  RegDeleteValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Run', '{#AutostartValue}');

  RemoveUserData := False;
  if not UninstallSilent then
  begin
    if MsgBox('是否同时删除用户配置、日志与证书？' + #13#10 +
              ExpandConstant('{userappdata}\CopyPartyPanel') + #13#10 +
              '选择“否”将保留这些数据，以后重新安装时可以继续使用。',
              mbConfirmation, MB_YESNO or MB_DEFBUTTON2) = IDYES then
      RemoveUserData := True;
  end;
  Result := True;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if (CurUninstallStep = usPostUninstall) and RemoveUserData then
    DelTree(ExpandConstant('{userappdata}\CopyPartyPanel'), True, True, True);
end;
