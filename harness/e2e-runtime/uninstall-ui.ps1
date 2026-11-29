# Drives the product's own uninstaller window as a person does (INST-005): reads what it says,
# sets the "Delete app data" check box as asked, presses Uninstall, answers the confirmation, and
# waits until the uninstaller has finished. Windows UI Automation; no input is typed or clicked by
# screen position. Writes what it saw as JSON to -Out.
#   -Uninstaller <path to uninstall.exe>  -DeleteData:$true|$false  -Out <json file>
param([Parameter(Mandatory = $true)][string]$Uninstaller, [bool]$DeleteData = $false, [Parameter(Mandatory = $true)][string]$Out)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$A = [System.Windows.Automation.AutomationElement]
$T = [System.Windows.Automation.TreeScope]
$C = [System.Windows.Automation.Condition]::TrueCondition
$seen = [ordered]@{ windowTexts = @(); checkbox = $null; confirmation = $null; finished = $false; error = $null }

function Find-Window([string]$Match, [int]$Seconds) {
  $until = (Get-Date).AddSeconds($Seconds)
  while ((Get-Date) -lt $until) {
    foreach ($w in $A::RootElement.FindAll($T::Children, $C)) {
      try { if ($w.Current.ClassName -eq '#32770' -and $w.Current.Name -like $Match) { return $w } } catch { }
    }
    Start-Sleep -Milliseconds 300
  }
  return $null
}
function Texts($w) { @($w.FindAll($T::Descendants, $C) | ForEach-Object { try { $_.Current.Name } catch { } } | Where-Object { $_ }) }
function Press($w, [string]$Id) {
  $button = $w.FindFirst($T::Descendants, (New-Object System.Windows.Automation.PropertyCondition($A::AutomationIdProperty, $Id)))
  if (-not $button) { throw "no button $Id in '$($w.Current.Name)'" }
  $button.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
}

try {
  $before = @($A::RootElement.FindAll($T::Children, $C) | ForEach-Object { try { $_.Current.NativeWindowHandle } catch { } })
  Start-Process -FilePath $Uninstaller | Out-Null
  # The uninstaller's window: a dialog titled with the product name that was not there before.
  $until = (Get-Date).AddSeconds(60); $window = $null
  while (-not $window -and (Get-Date) -lt $until) {
    $w = Find-Window '*Jouzu Desktop*' 2
    if ($w -and $before -notcontains $w.Current.NativeWindowHandle) { $window = $w }
  }
  if (-not $window) { throw 'the uninstaller window did not open within 60 s' }
  Start-Sleep -Milliseconds 800
  $seen.windowTexts = Texts $window
  $box = $window.FindFirst($T::Descendants, (New-Object System.Windows.Automation.PropertyCondition($A::ControlTypeProperty, [System.Windows.Automation.ControlType]::CheckBox)))
  if (-not $box) { throw 'the uninstaller shows no check box for deleting app data' }
  $seen.checkbox = $box.Current.Name
  $toggle = $box.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern)
  $want = if ($DeleteData) { 'On' } else { 'Off' }
  if ($toggle.Current.ToggleState.ToString() -ne $want) { $toggle.Toggle() }
  Press $window '1'   # Uninstall
  if ($DeleteData) {
    # The confirmation names what is deleted; answer Yes.
    $until = (Get-Date).AddSeconds(30); $box2 = $null
    while (-not $box2 -and (Get-Date) -lt $until) {
      foreach ($w in $window.FindAll($T::Children, $C) + $A::RootElement.FindAll($T::Children, $C)) {
        try { if ($w.Current.ClassName -eq '#32770' -and $w.Current.NativeWindowHandle -ne $window.Current.NativeWindowHandle -and $w.FindFirst($T::Descendants, (New-Object System.Windows.Automation.PropertyCondition($A::AutomationIdProperty, '6')))) { $box2 = $w } } catch { }
      }
      Start-Sleep -Milliseconds 300
    }
    if (-not $box2) { throw 'no confirmation was shown after choosing to delete app data' }
    $seen.confirmation = (Texts $box2) -join "`n"
    Press $box2 '6'   # Yes
  }
  # Wait for the uninstaller to finish: its window closes, or its last page offers Close.
  $until = (Get-Date).AddMinutes(5)
  while ((Get-Date) -lt $until) {
    $still = $false
    try { $null = $window.Current.Name; $still = $true } catch { }
    if (-not $still) { $seen.finished = $true; break }
    try {
      $close = $window.FindFirst($T::Descendants, (New-Object System.Windows.Automation.PropertyCondition($A::AutomationIdProperty, '1')))
      if ($close -and $close.Current.IsEnabled -and -not ($window.FindFirst($T::Descendants, (New-Object System.Windows.Automation.PropertyCondition($A::ControlTypeProperty, [System.Windows.Automation.ControlType]::CheckBox))))) {
        $seen.windowTexts += Texts $window
        $close.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
      }
    } catch { }
    Start-Sleep -Milliseconds 500
  }
  if (-not $seen.finished) { throw 'the uninstaller did not finish within 5 min' }
} catch { $seen.error = $_.Exception.Message }
$seen | ConvertTo-Json -Depth 4 | Set-Content -Path $Out -Encoding UTF8
