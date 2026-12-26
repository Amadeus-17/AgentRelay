param(
  [string]$Root = (Join-Path $env:LOCALAPPDATA 'DeskDuo\butler\live2d'),
  [switch]$Force
)

$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory -Force -Path $Root | Out-Null

$coreDst = Join-Path $Root 'live2dcubismcore.min.js'
if ($Force -or -not (Test-Path $coreDst) -or (Get-Item $coreDst).Length -lt 100000) {
  Write-Host '[Amadeus] Downloading Live2D Cubism 5 Core...'
  Invoke-WebRequest -UseBasicParsing -Uri 'https://cubism.live2d.com/sdk-web/cubismcore/live2dcubismcore.min.js' -OutFile $coreDst
}

$tmp = Join-Path $env:TEMP ('amadeus-assets-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
try {
  $modelDst = Join-Path $Root 'amadeus-kurisu'
  $bgDst = Join-Path $Root 'bg'
  if ($Force -or -not (Test-Path (Join-Path $modelDst 'kurisu.model3.json')) -or -not (Test-Path (Join-Path $bgDst 'amadeus-grid.png'))) {
    Write-Host '[Amadeus] Fetching authentic Amadeus Lab-Coat Kurisu Live2D + backdrop + logo...'
    $akatoshTmp = Join-Path $tmp 'akatosh'
    git clone --depth 1 --filter=blob:none --sparse https://github.com/Akatosh6DW/Amadeus.git $akatoshTmp | Out-Null
    Push-Location $akatoshTmp
    try {
      git sparse-checkout set 'assets/live2d/AiPoetKurisu' 'assets/boot' 'assets/amadeus_logo_original.png' | Out-Null
    } finally {
      Pop-Location
    }
    if (Test-Path $modelDst) { Remove-Item -LiteralPath $modelDst -Recurse -Force }
    Copy-Item -LiteralPath (Join-Path $akatoshTmp 'assets\live2d\AiPoetKurisu') -Destination $modelDst -Recurse -Force

    # Enable native EyeBlink and LipSync parameter groups in kurisu.model3.json
    $m3 = Join-Path $modelDst 'kurisu.model3.json'
    $json = Get-Content -LiteralPath $m3 -Raw -Encoding UTF8 | ConvertFrom-Json
    $json.Groups = @(
      @{ Target = 'Parameter'; Name = 'LipSync'; Ids = @('ParamMouthOpenY') },
      @{ Target = 'Parameter'; Name = 'EyeBlink'; Ids = @('ParamEyeLOpen', 'ParamEyeROpen') }
    )
    $json | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $m3 -Encoding UTF8

    New-Item -ItemType Directory -Force -Path $bgDst | Out-Null
    Copy-Item -LiteralPath (Join-Path $akatoshTmp 'assets\boot\amadeus_background_frame084_outpaint_grid_v5.png') -Destination (Join-Path $bgDst 'amadeus-grid.png') -Force
    Copy-Item -LiteralPath (Join-Path $akatoshTmp 'assets\amadeus_logo_original.png') -Destination (Join-Path $bgDst 'amadeus-logo.png') -Force
  }

  $voicesDst = Join-Path $Root 'voices'
  if ($Force -or -not (Test-Path (Join-Path $voicesDst 'greeting\hello.ogg'))) {
    Write-Host '[Amadeus] Fetching 10-slot Amadeus status voice clips...'
    $yinkTmp = Join-Path $tmp 'yink'
    git clone --depth 1 --filter=blob:none --sparse https://github.com/Yink/Amadeus.git $yinkTmp | Out-Null
    Push-Location $yinkTmp
    try {
      git sparse-checkout set 'app/src/main/res/raw' | Out-Null
    } finally {
      Pop-Location
    }
    $rawDir = Join-Path $yinkTmp 'app\src\main\res\raw'
    $voiceMap = @{
      greeting         = @('hello.ogg', 'ask_me_whatever.ogg', 'pleased_to_meet_you.ogg')
      listening        = @('what_is_it.ogg', 'what_do_you_want.ogg')
      thinking         = @('i_see.ogg', 'i_guess.ogg')
      reply_normal     = @('nice.ogg', 'heheh.ogg', 'could_i_help.ogg')
      reply_experiment = @('memory_complex.ogg', 'humans_software.ogg', 'ok.ogg')
      reply_uncertain  = @('tm_scientist_no_evidence.ogg', 'huh_why_say.ogg', 'sorry.ogg')
      dispatch_ready   = @('you_sure.ogg')
      dispatch_done    = @('ok.ogg', 'look_forward_to_working.ogg')
      approval_alert   = @('tone.ogg', 'senpai_question.ogg')
      tap              = @('dont_add_tina.ogg', 'dont_call_me_like_that.ogg', 'christina.ogg', 'gah.ogg', 'daga_kotowaru.ogg', 'this_guy_hopeless.ogg', 'whats_so_funny_senpai.ogg')
    }
    if (Test-Path $voicesDst) { Remove-Item -LiteralPath $voicesDst -Recurse -Force }
    foreach ($slot in $voiceMap.Keys) {
      $slotDir = Join-Path $voicesDst $slot
      New-Item -ItemType Directory -Force -Path $slotDir | Out-Null
      foreach ($clip in $voiceMap[$slot]) {
        Copy-Item -LiteralPath (Join-Path $rawDir $clip) -Destination (Join-Path $slotDir $clip) -Force
      }
    }
  }
} finally {
  if (Test-Path $tmp) { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
}

$files = Get-ChildItem $Root -Recurse -File
Write-Host ("[Amadeus] Assets ready at $Root (" + $files.Count + " files, " + [math]::Round((($files | Measure-Object Length -Sum).Sum / 1MB), 2) + " MB)")
