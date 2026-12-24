"""PowerShell helper script for native Windows SMB shares (one or many folders).

Kept in its own module so the embedded script stays readable. It is executed
with ``powershell.exe -File`` and communicates through environment variables:

- ``CPP_SMB_MODE``: ``apply`` (reconcile the desired list) or ``remove`` (delete
  every panel-managed share and restore the anonymous-access policy)
- ``CPP_SMB_ITEMS``: JSON array of ``{name, folder, writable, anonymous}``
- ``CPP_SMB_DESC``, ``CPP_DATA_DIR`` (stores ``smb_anonymous.json``)

Result on stdout: ``{"ok": bool, "message": "...", "failed": [...]}``.
"""

PS_SMB_SCRIPT = r"""
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch {}
$mode = $env:CPP_SMB_MODE
if (-not $mode) { $mode = 'apply' }
$dataDir = $env:CPP_DATA_DIR
$marker = Join-Path $dataDir 'smb_anonymous.json'
$lanman = 'HKLM:\SYSTEM\CurrentControlSet\Services\LanmanServer\Parameters'
$lsa = 'HKLM:\SYSTEM\CurrentControlSet\Control\Lsa'
$wks = 'HKLM:\SYSTEM\CurrentControlSet\Services\LanmanWorkstation\Parameters'
$icacls = Join-Path $env:SystemRoot 'System32\icacls.exe'
$guestSid = '*S-1-5-32-546'
$script:lanmanChanged = $false

function Write-Result([bool]$ok, [string]$msg, [object[]]$failed) {
  $out = [pscustomobject]@{ ok = $ok; message = $msg; failed = @($failed) }
  $out | ConvertTo-Json -Depth 5 -Compress
}

function Set-Dword([string]$path, [string]$prop, [int]$value) {
  if (-not (Test-Path -LiteralPath $path)) { New-Item -Path $path -Force | Out-Null }
  $cur = $null
  try { $cur = (Get-ItemProperty -LiteralPath $path -Name $prop -ErrorAction Stop).$prop } catch { $cur = $null }
  if ($null -eq $cur -or [int]$cur -ne $value) {
    New-ItemProperty -LiteralPath $path -Name $prop -Value $value -PropertyType DWord -Force | Out-Null
    if ($path -eq $lanman) { $script:lanmanChanged = $true }
    return $true
  }
  return $false
}

function Set-RegValueOrRemove([string]$path, [string]$prop, [int]$value) {
  if ($value -lt 0) {
    try { Remove-ItemProperty -LiteralPath $path -Name $prop -ErrorAction SilentlyContinue } catch {}
  } else {
    Set-Dword $path $prop $value | Out-Null
  }
}

function Get-Dword([string]$path, [string]$prop, [int]$fallback) {
  try {
    $v = (Get-ItemProperty -LiteralPath $path -Name $prop -ErrorAction Stop).$prop
    if ($null -ne $v) { return [int]$v }
  } catch {}
  return $fallback
}

# "D:\" must keep its trailing backslash ("D:" is a drive-relative path and
# New-SmbShare rejects it), while every other path must not end with a backslash.
function Normalize-Folder([string]$p) {
  if (-not $p) { return '' }
  try {
    $full = [System.IO.Path]::GetFullPath($p)
  } catch {
    return $p.TrimEnd('\')
  }
  $root = $null
  try { $root = [System.IO.Path]::GetPathRoot($full) } catch { $root = $null }
  if ($root -and ($full.Length -le $root.Length)) { return $root }
  return $full.TrimEnd('\')
}

$script:guestName = $null
function Get-GuestName {
  if ($script:guestName) { return $script:guestName }
  try {
    $guest = Get-WmiObject Win32_UserAccount -Filter "LocalAccount=True" | Where-Object { $_.SID -like '*-501' } | Select-Object -First 1
    if ($guest) { $script:guestName = [string]$guest.Name; return $script:guestName }
  } catch {}
  $script:guestName = 'Guest'
  return $script:guestName
}

function Get-GuestEnabled {
  try {
    $gname = Get-GuestName
    $adsi = [ADSI]("WinNT://" + $env:COMPUTERNAME + "/" + $gname + ",user")
    $flags = [int]$adsi.UserFlags.Value
    return (($flags -band 2) -eq 0)
  } catch { return $false }
}

function Get-EveryoneName {
  try {
    return (New-Object System.Security.Principal.SecurityIdentifier('S-1-1-0')).Translate([System.Security.Principal.NTAccount]).Value
  } catch { return 'Everyone' }
}

function Set-GuestEnabled([bool]$on) {
  $gname = Get-GuestName
  $ok = $false
  try {
    $adsi = [ADSI]("WinNT://" + $env:COMPUTERNAME + "/" + $gname + ",user")
    $flags = [int]$adsi.UserFlags.Value
    $disabled = (($flags -band 2) -ne 0)
    if ($on -and $disabled) {
      $adsi.UserFlags.Value = ($flags -band (-bnot 2))
      $adsi.SetInfo()
    } elseif ((-not $on) -and (-not $disabled)) {
      $adsi.UserFlags.Value = ($flags -bor 2)
      $adsi.SetInfo()
    }
    if ($on) {
      try {
        if ([bool]$adsi.PasswordRequired) { $adsi.PasswordRequired = $false; $adsi.SetInfo() }
      } catch {}
    }
    $ok = $true
  } catch { $ok = $false }
  if (-not $ok) {
    $flag = '/active:no'
    if ($on) { $flag = '/active:yes' }
    & net.exe user $gname $flag | Out-Null
    $rc = $LASTEXITCODE
    if ($on -and $rc -ne 0) { throw ("启用来宾（Guest）账户失败（退出码 " + $rc + "）") }
  }
}

function Get-NullShares {
  try {
    $v = (Get-ItemProperty -LiteralPath $lanman -Name 'NullSessionShares' -ErrorAction Stop).NullSessionShares
    return @($v | Where-Object { $_ })
  } catch { return @() }
}

function Set-NullShares([string[]]$arr) {
  $clean = @($arr | Where-Object { $_ })
  if ($clean.Count -gt 0) {
    New-ItemProperty -LiteralPath $lanman -Name 'NullSessionShares' -Value ([string[]]$clean) -PropertyType MultiString -Force | Out-Null
  } else {
    try { Remove-ItemProperty -LiteralPath $lanman -Name 'NullSessionShares' -ErrorAction SilentlyContinue } catch {}
  }
}

function Get-DenyNetTokens {
  $tmp = Join-Path $env:TEMP ("cpp_sec_" + [guid]::NewGuid().ToString('N') + ".inf")
  try {
    & secedit.exe /export /cfg $tmp /areas USER_RIGHTS /quiet | Out-Null
    if (-not (Test-Path -LiteralPath $tmp)) { throw "读取本机安全策略失败（secedit 导出无输出）" }
    $line = Get-Content -LiteralPath $tmp -Encoding Unicode | Where-Object { $_ -match '^\s*SeDenyNetworkLogonRight\s*=' } | Select-Object -First 1
    if (-not $line) { return @() }
    $val = ($line -replace '^\s*SeDenyNetworkLogonRight\s*=\s*', '').Trim()
    if (-not $val) { return @() }
    return @($val -split '\s*,\s*' | Where-Object { $_ })
  } finally {
    Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
  }
}

function Set-DenyNetTokens([string[]]$tokens) {
  $tmp = Join-Path $env:TEMP ("cpp_sec_" + [guid]::NewGuid().ToString('N') + ".inf")
  $db = Join-Path $env:TEMP ("cpp_sec_" + [guid]::NewGuid().ToString('N') + ".sdb")
  try {
    & secedit.exe /export /cfg $tmp /areas USER_RIGHTS /quiet | Out-Null
    if (-not (Test-Path -LiteralPath $tmp)) { throw "更新本机安全策略失败（secedit 导出无输出）" }
    $lines = @(Get-Content -LiteralPath $tmp -Encoding Unicode)
    $val = (@($tokens | Where-Object { $_ }) -join ',')
    $out = @()
    $found = $false
    $inserted = $false
    foreach ($l in $lines) {
      if ($l -match '^\s*SeDenyNetworkLogonRight\s*=') {
        $found = $true
        # secedit keeps the old right when the line is omitted, so an empty value is
        # written to explicitly clear it.
        $out += ('SeDenyNetworkLogonRight = ' + $val)
      } elseif ($l -match '^\s*\[Privilege Rights\]\s*$') {
        $out += $l
        if ($val) { $out += ('SeDenyNetworkLogonRight = ' + $val); $inserted = $true }
      } else {
        $out += $l
      }
    }
    if ((-not $found) -and (-not $inserted) -and $val) {
      $out = @('[Unicode]', 'Unicode=yes', '[Privilege Rights]', ('SeDenyNetworkLogonRight = ' + $val), '[Version]', 'signature="$CHICAGO$"', 'Revision=1')
    }
    Set-Content -LiteralPath $tmp -Value $out -Encoding Unicode
    & secedit.exe /configure /db $db /cfg $tmp /areas USER_RIGHTS /quiet | Out-Null
    if ($LASTEXITCODE -ne 0) { throw ("更新本机安全策略（网络登录权限）失败，退出码 " + $LASTEXITCODE + "，请以管理员身份重试") }
  } finally {
    Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $db -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath ($db + '.sdb') -Force -ErrorAction SilentlyContinue
  }
}

function Test-GuestToken([string]$tok) {
  if (-not $tok) { return $false }
  $t = $tok.Trim()
  if ($t -ieq (Get-GuestName)) { return $true }
  if ($t -match '-501$') { return $true }
  return $false
}

function Read-Marker {
  if (-not (Test-Path -LiteralPath $marker)) { return $null }
  try { return (Get-Content -LiteralPath $marker -Raw -Encoding UTF8 | ConvertFrom-Json) } catch { return $null }
}

# Accept both the current marker ({acl:[{folder,perm}], null_shares:[...], orig:{}})
# and the older single-share format ({acl_folders:[...], orig:{}}).
function Get-OldAcl($state) {
  $list = @()
  if (-not $state) { return $list }
  if ($state.acl) {
    foreach ($a in @($state.acl)) {
      $f = [string]$a.folder
      if ($f) { $list += @{ folder = $f; perm = [string]$a.perm } }
    }
  } elseif ($state.acl_folders) {
    foreach ($f in @($state.acl_folders)) {
      $fs = [string]$f
      if ($fs) { $list += @{ folder = $fs; perm = '' } }
    }
  }
  return $list
}

# Reconcile the Windows Guest / anonymous-access policy for the given anonymous shares.
# $anonItems: array of @{ name; folder; writable }
function Enable-Anon([object[]]$anonItems) {
  if (-not (Test-Path -LiteralPath $dataDir)) { New-Item -ItemType Directory -Path $dataDir -Force | Out-Null }
  $state = Read-Marker
  $oldAcl = @(Get-OldAcl $state)
  $oldNull = @()
  if ($state) {
    if ($state.null_shares) { $oldNull = @($state.null_shares | ForEach-Object { [string]$_ }) }
  }
  $newFolders = @()
  $newNames = @()
  foreach ($it in @($anonItems)) {
    $f = [string]$it.folder
    if ($f -and ($newFolders -notcontains $f)) { $newFolders += $f }
    $n = [string]$it.name
    if ($n -and ($newNames -notcontains $n)) { $newNames += $n }
  }
  # drop Guest NTFS access from folders that are no longer anonymous
  foreach ($oa in @($oldAcl)) {
    $of = [string]$oa.folder
    if ($of -and ($newFolders -notcontains $of) -and (Test-Path -LiteralPath $of -PathType Container)) {
      & $icacls $of /remove:g $guestSid /T /C /Q | Out-Null
    }
  }
  $denyTokens = @(Get-DenyNetTokens)
  $orig = $null
  if ($state -and $state.orig) {
    $o = $state.orig
    $ig = -1
    if ($null -ne $o.insecure_guest) { $ig = [int]$o.insecure_guest }
    $orig = @{
      restrict = [int]$o.restrict
      eia = [int]$o.eia
      lbpu = [int]$o.lbpu
      guest = [bool]$o.guest
      insecure_guest = $ig
      deny_network = @($o.deny_network | Where-Object { $_ } | ForEach-Object { [string]$_ })
    }
  } else {
    $orig = @{
      restrict = (Get-Dword $lanman 'RestrictNullSessAccess' 1)
      eia = (Get-Dword $lsa 'EveryoneIncludesAnonymous' 0)
      lbpu = (Get-Dword $lsa 'LimitBlankPasswordUse' 1)
      guest = (Get-GuestEnabled)
      insecure_guest = (Get-Dword $wks 'AllowInsecureGuestAuth' -1)
      deny_network = @($denyTokens)
    }
  }
  $newAcl = @()
  foreach ($it in @($anonItems)) {
    $f = [string]$it.folder
    if (-not $f) { continue }
    if (-not (Test-Path -LiteralPath $f -PathType Container)) { continue }
    $perm = '(OI)(CI)(RX)'
    $pcode = 'RX'
    if ([bool]$it.writable) { $perm = '(OI)(CI)(M)'; $pcode = 'M' }
    $prev = $null
    foreach ($oa in @($oldAcl)) { if ([string]$oa.folder -ieq $f) { $prev = $oa; break } }
    if (-not ($prev -and ([string]$prev.perm -eq $pcode))) {
      & $icacls $f /remove:g $guestSid /T /C /Q | Out-Null
      & $icacls $f /grant:r ($guestSid + ':' + $perm) /T /C /Q | Out-Null
      if ($LASTEXITCODE -ne 0) { throw ("给来宾账户授予共享文件夹 NTFS 权限失败（icacls 退出码 " + $LASTEXITCODE + "）：" + $f) }
    }
    $newAcl += @{ folder = $f; perm = $pcode }
  }
  $markerObj = @{ acl = @($newAcl); null_shares = @($newNames); orig = $orig }
  $markerObj | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $marker -Encoding UTF8
  Set-GuestEnabled $true
  Set-Dword $lanman 'RestrictNullSessAccess' 0 | Out-Null
  Set-Dword $lsa 'EveryoneIncludesAnonymous' 1 | Out-Null
  Set-Dword $lsa 'LimitBlankPasswordUse' 0 | Out-Null
  $cur = @(Get-NullShares)
  $after = @()
  foreach ($x in $cur) {
    if (($oldNull -contains $x) -and ($newNames -notcontains $x)) { continue }
    $after += $x
  }
  foreach ($n in $newNames) { if ($after -notcontains $n) { $after += $n } }
  if (($after -join "`n") -ne ($cur -join "`n")) {
    Set-NullShares $after
    $script:lanmanChanged = $true
  }
  $keep = @($denyTokens | Where-Object { -not (Test-GuestToken $_) })
  if ($keep.Count -ne $denyTokens.Count) { Set-DenyNetTokens $keep }
  Set-Dword $wks 'AllowInsecureGuestAuth' 1 | Out-Null
}

function Revert-Anon {
  if (-not (Test-Path -LiteralPath $marker)) { return }
  $state = Read-Marker
  $oldAcl = @(Get-OldAcl $state)
  $oldNull = @()
  if ($state) {
    if ($state.null_shares) { $oldNull = @($state.null_shares | ForEach-Object { [string]$_ }) }
  }
  foreach ($oa in @($oldAcl)) {
    $f = [string]$oa.folder
    if ($f -and (Test-Path -LiteralPath $f -PathType Container)) {
      & $icacls $f /remove:g $guestSid /T /C /Q | Out-Null
    }
  }
  $origR = 1
  $origE = 0
  $origL = 1
  $origG = $false
  $origIG = -1
  $origDeny = $null
  if ($state -and $state.orig) {
    $origR = [int]$state.orig.restrict
    $origE = [int]$state.orig.eia
    $origL = [int]$state.orig.lbpu
    $origG = [bool]$state.orig.guest
    if ($null -ne $state.orig.insecure_guest) { $origIG = [int]$state.orig.insecure_guest }
    if ($null -ne $state.orig.deny_network) { $origDeny = @($state.orig.deny_network | Where-Object { $_ } | ForEach-Object { [string]$_ }) }
  }
  Set-Dword $lanman 'RestrictNullSessAccess' $origR | Out-Null
  Set-Dword $lsa 'EveryoneIncludesAnonymous' $origE | Out-Null
  Set-Dword $lsa 'LimitBlankPasswordUse' $origL | Out-Null
  $before = @(Get-NullShares)
  $after = @($before | Where-Object { $oldNull -notcontains $_ })
  if ($after.Count -ne $before.Count) {
    Set-NullShares $after
    $script:lanmanChanged = $true
  }
  if ($null -ne $origDeny) {
    $curDeny = @(Get-DenyNetTokens)
    if (($curDeny -join ',') -ne ($origDeny -join ',')) {
      try { Set-DenyNetTokens $origDeny } catch {}
    }
  }
  Set-RegValueOrRemove $wks 'AllowInsecureGuestAuth' $origIG
  Set-GuestEnabled $origG
  Remove-Item -LiteralPath $marker -Force -ErrorAction SilentlyContinue
}

$failed = @()
$msgs = @()
try {
  Import-Module SmbShare -ErrorAction Stop
  $desired = @()
  $seen = @{}
  if ($mode -ne 'remove' -and $env:CPP_SMB_ITEMS) {
    $parsed = @($env:CPP_SMB_ITEMS | ConvertFrom-Json)
    foreach ($it in $parsed) {
      $nm = [string]$it.name
      if (-not $nm) { continue }
      $key = $nm.ToLower()
      if ($seen.ContainsKey($key)) { continue }
      $seen[$key] = $true
      $desired += $it
    }
  }

  $all = @()
  try { $all = @(Get-SmbShare -ErrorAction Stop) } catch { $all = @() }
  $mine = @($all | Where-Object { $_.Description -like 'CopyParty*' })
  $removedCount = 0
  # remove shares we created earlier that are no longer desired
  foreach ($s in $mine) {
    $key = ([string]$s.Name).ToLower()
    if (-not $seen.ContainsKey($key)) {
      try { Remove-SmbShare -Name $s.Name -Force -ErrorAction Stop; $removedCount += 1 } catch {}
    }
  }

  foreach ($it in $desired) {
    $nm = [string]$it.name
    $folder = Normalize-Folder ([string]$it.folder)
    $writable = [bool]$it.writable
    try {
      if (-not $folder -or -not (Test-Path -LiteralPath $folder -PathType Container)) {
        throw ("共享文件夹不存在或不是文件夹：" + $folder)
      }
      $existing = $null
      try { $existing = Get-SmbShare -Name $nm -ErrorAction SilentlyContinue } catch { $existing = $null }
      if ($existing) {
        $rawPath = ''
        try { $rawPath = [string]$existing.Path } catch { $rawPath = '' }
        $exPath = Normalize-Folder $rawPath
        $isMine = ($existing.Description -like 'CopyParty*') -and ($exPath -ieq $folder)
        if (-not $isMine) {
          throw ("系统中已存在同名 SMB 共享「" + $nm + "」（指向 " + $rawPath + "）。请先在「计算机管理 → 共享文件夹」中重命名或删除该共享，或在文件夹设置里换一个 SMB 共享名后重新保存。")
        }
        $curChange = $false
        $probeOk = $false
        try {
          $acc = @(Get-SmbShareAccess -Name $nm -ErrorAction Stop)
          $allow = @($acc | Where-Object { $_.AccessControlType -eq 'Allow' -and ($_.AccessRight -eq 'Change' -or $_.AccessRight -eq 'Full') })
          $curChange = ($allow.Count -gt 0)
          $probeOk = $true
        } catch { $probeOk = $false }
        if ($probeOk -and ($curChange -ne $writable)) {
          Remove-SmbShare -Name $nm -Force -ErrorAction Stop
          $existing = $null
        }
      }
      if (-not $existing) {
        $everyone = Get-EveryoneName
        $desc = $env:CPP_SMB_DESC
        if ($writable) {
          New-SmbShare -Name $nm -Path $folder -Description $desc -ChangeAccess $everyone -ErrorAction Stop | Out-Null
        } else {
          New-SmbShare -Name $nm -Path $folder -Description $desc -ReadAccess $everyone -ErrorAction Stop | Out-Null
        }
        $modeText = '只读'
        if ($writable) { $modeText = '读写' }
        $msgs += ("SMB 共享 " + $nm + " 已就绪（" + $modeText + "）")
      } else {
        $msgs += ("SMB 共享 " + $nm + " 已就绪")
      }
    } catch {
      $failed += @{ name = $nm; message = $_.Exception.Message }
    }
  }

  # anonymous policy: only for shares that were created/updated successfully
  $anonItems = @()
  foreach ($it in $desired) {
    if (-not [bool]$it.anonymous) { continue }
    $nm = [string]$it.name
    $bad = $false
    foreach ($f in $failed) { if ([string]$f.name -eq $nm) { $bad = $true } }
    if ($bad) { continue }
    $anonItems += @{ name = $nm; folder = (Normalize-Folder ([string]$it.folder)); writable = [bool]$it.writable }
  }
  if ($anonItems.Count -eq 0) {
    try { Revert-Anon } catch { $msgs += ("恢复匿名 SMB 系统策略失败：" + $_.Exception.Message) }
  } else {
    try {
      Enable-Anon $anonItems
    } catch {
      $failed += @{ name = '*anon'; message = $_.Exception.Message }
    }
  }
  if ($script:lanmanChanged) {
    try { Restart-Service -Name LanmanServer -Force -ErrorAction Stop } catch {
      $msgs += '服务参数已写入，重启电脑后完全生效'
    }
  }
  if ($mode -eq 'remove') {
    if ($removedCount -gt 0) { $msgs += 'SMB 共享已停止并移除' } else { $msgs += 'SMB 共享已停止' }
  }
  $ok = ($failed.Count -eq 0)
  $msg = ($msgs -join '；')
  if (-not $ok) {
    $errs = @()
    foreach ($f in $failed) { $errs += ([string]$f.name + '：' + [string]$f.message) }
    if ($msg) { $msg = $msg + '；' }
    $msg = $msg + ($errs -join '；')
  }
  Write-Result $ok $msg $failed
  exit 0
} catch {
  $e = $_.Exception.Message
  $f2 = @($failed) + @(@{ name = '*'; message = $e })
  try { Write-Result $false $e $f2 } catch {}
  exit 1
}
"""
