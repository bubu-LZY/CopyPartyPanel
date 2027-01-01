; Inno Setup script for CopyParty 面板 2.0 (Electron + 内置文件服务)
; Build: "C:\Program Files\Inno Setup 7\ISCC.exe" installer\CopyPartyPanel.iss

#define MyAppName "CopyParty 面板"
#define MyAppVersion "2.0.0"
#define MyAppPublisher "CopyParty Panel"
#define MyAppExeName "CopyPartyPanel.exe"
#define MyAppId "{{8E2D6F1C-3B5A-4C7E-9D1F-2A6B8C4E0F73}"
#define FirewallRule "CopyParty Panel"
#define SmbFirewallRule "CopyParty Panel (SMB 445)"
#define AutostartValue "CopyPartyPanel"

[Setup]
AppId={#MyAppId}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppVerName={#MyAppName} {#MyAppVersion}
AppPublisher={#MyAppPublisher}
AppPublisherURL=https://github.com/bubu-LZY/CopyPartyPanel
AppSupportURL=https://github.com/bubu-LZY/CopyPartyPanel/issues
AppUpdatesURL=https://github.com/bubu-LZY/CopyPartyPanel/releases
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
SetupIconFile=..\src\assets\app.ico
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
VersionInfoVersion=2.0.0.0
VersionInfoCompany={#MyAppPublisher}
VersionInfoDescription={#MyAppName} 安装程序
VersionInfoProductName={#MyAppName}
VersionInfoProductVersion={#MyAppVersion}

[Languages]
Name: "chinesesimplified"; MessagesFile: "compiler:Languages\ChineseSimplified.isl"

[Tasks]
Name: "autostart"; Description: "登录 Windows 后自动启动（推荐）"; GroupDescription: "启动选项："; Flags: checkedonce
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked
Name: "winfsp"; Description: "安装 WinFsp 磁盘挂载驱动（WebDAV / FTP / SFTP 挂载盘符需要）"; GroupDescription: "可选组件："; Flags: checkedonce

[InstallDelete]
; 1.x（Python + copyparty）遗留文件，升级时清掉，避免和新版混在一起
Type: files; Name: "{app}\copyparty.exe"
Type: filesandordirs; Name: "{app}\_internal"
Type: filesandordirs; Name: "{app}\vendor"
Type: filesandordirs; Name: "{app}\resources\app"

[Files]
Source: "..\dist\CopyPartyPanel-win32-x64\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\LICENSE"; DestName: "LICENSE-CopyPartyPanel.txt"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{group}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; Comment: "打开 CopyParty 面板"
Name: "{group}\卸载 {#MyAppName}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#MyAppExeName}"; Description: "{cm:LaunchProgram,{#MyAppName}}"; Flags: nowait postinstall skipifsilent runasoriginaluser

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
  // 升级安装：先结束正在运行的面板与内置挂载进程，避免文件占用
  ExecHidden(ExpandConstant('{sys}\taskkill.exe'), '/F /IM {#MyAppExeName}');
  ExecHidden(ExpandConstant('{sys}\taskkill.exe'), '/F /IM copyparty.exe');
  ExecHidden(ExpandConstant('{sys}\taskkill.exe'), '/F /IM rclone.exe');
  Sleep(600);
  Result := '';
end;

procedure InstallFirewallRules;
var
  Netsh: String;
begin
  Netsh := ExpandConstant('{sys}\netsh.exe');
  // 面板程序本身：HTTP / WebDAV / FTP / SFTP 端口
  ExecHidden(Netsh, 'advfirewall firewall delete rule name="{#FirewallRule}"');
  ExecHidden(Netsh, 'advfirewall firewall add rule name="{#FirewallRule}" dir=in action=allow program="' + ExpandConstant('{app}\{#MyAppExeName}') + '" enable=yes profile=private');
  // 1.x 遗留规则
  ExecHidden(Netsh, 'advfirewall firewall delete rule name="CopyParty Panel (copyparty.exe)"');
  ExecHidden(Netsh, 'advfirewall firewall delete rule name="CopyParty Panel (MCP)"');
  // 1.x 遗留的登录计划任务（2.0 改用 HKCU Run 自启）
  ExecHidden(ExpandConstant('{sys}\schtasks.exe'), '/Delete /TN "CopyPartyPanel" /F');
  // Windows 原生 SMB：仅在专用网络配置文件放行 TCP 445
  ExecHidden(Netsh, 'advfirewall firewall delete rule name="{#SmbFirewallRule}"');
  ExecHidden(Netsh, 'advfirewall firewall add rule name="{#SmbFirewallRule}" dir=in action=allow protocol=TCP localport=445 enable=yes profile=private');
end;

function WinFspInstalled: Boolean;
begin
  Result := FileExists(ExpandConstant('{commonpf32}\WinFspin\winfsp-x64.dll')) or
            FileExists(ExpandConstant('{commonpf}\WinFspin\winfsp-x64.dll'));
end;

procedure InstallWinFsp;
var
  Msi: String;
begin
  if not WizardIsTaskSelected('winfsp') then exit;
  if WinFspInstalled then exit;
  Msi := ExpandConstant('{app}\resources\app\vendor\winfsp\winfsp-2.2.26215.msi');
  if not FileExists(Msi) then exit;
  ExecHidden(ExpandConstant('{sys}\msiexec.exe'), '/i "' + Msi + '" /qn /norestart');
end;

procedure InstallAutostart;
var
  ExePath: String;
begin
  ExePath := ExpandConstant('{app}\{#MyAppExeName}');
  RegWriteStringValue(HKA, 'Software\Microsoft\Windows\CurrentVersion\Run', '{#AutostartValue}', '"' + ExePath + '" --autostart');
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssPostInstall then
  begin
    InstallFirewallRules;
    InstallWinFsp;
    if WizardIsTaskSelected('autostart') then
      InstallAutostart
    else
      RegDeleteValue(HKA, 'Software\Microsoft\Windows\CurrentVersion\Run', '{#AutostartValue}');
  end;
end;

function InitializeUninstall(): Boolean;
var
  ExePath, Netsh: String;
begin
  ExePath := ExpandConstant('{app}\{#MyAppExeName}');
  ExecHidden(ExpandConstant('{sys}\taskkill.exe'), '/F /IM {#MyAppExeName}');
  ExecHidden(ExpandConstant('{sys}\taskkill.exe'), '/F /IM rclone.exe');
  Sleep(400);

  Netsh := ExpandConstant('{sys}\netsh.exe');
  ExecHidden(Netsh, 'advfirewall firewall delete rule name="{#FirewallRule}"');
  ExecHidden(Netsh, 'advfirewall firewall delete rule name="{#SmbFirewallRule}"');

  RegDeleteValue(HKA, 'Software\Microsoft\Windows\CurrentVersion\Run', '{#AutostartValue}');
  RegDeleteValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\Run', '{#AutostartValue}');
  ExecHidden(ExpandConstant('{sys}\schtasks.exe'), '/Delete /TN "CopyPartyPanel" /F');
  ExecHidden(ExpandConstant('{sys}\net.exe'), 'share CopyParty /delete /y');

  RemoveUserData := False;
  if not UninstallSilent then
  begin
    if MsgBox('是否同时删除用户配置与日志？' + #13#10 +
              ExpandConstant('{userappdata}\CopyPartyNext') + #13#10 +
              '选择“否”将保留这些数据，以后重新安装时可以继续使用。',
              mbConfirmation, MB_YESNO or MB_DEFBUTTON2) = IDYES then
      RemoveUserData := True;
  end;
  Result := True;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if (CurUninstallStep = usPostUninstall) and RemoveUserData then
    DelTree(ExpandConstant('{userappdata}\CopyPartyNext'), True, True, True);
end;
