@echo off
rem DRVO - read-only Chrome profile detection.
rem Finds the Chrome profile folder(s) in which DRVO (extension id eonbilgoipcmbfneflamndjcbifckpmc) is installed,
rem by reading ONLY that extension's entry (its folder path) in each profile's preference files, plus the profile
rem display names from "Local State", and the SIZE of DRVO's own storage folder. Nothing is changed.
rem No cookies, passwords, history or storage contents are read.
rem Result: chrome-profile.detected.txt next to this script. The launcher uses chrome-profile.txt (set after verification).
setlocal
set "OUT=%~dp0chrome-profile.detected.txt"
powershell -NoProfile -Command "$q=[char]34; $id='eonbilgoipcmbfneflamndjcbifckpmc'; $ud=Join-Path $env:LOCALAPPDATA 'Google\Chrome\User Data'; $names=@{}; try { $ls=Get-Content -Raw -LiteralPath (Join-Path $ud 'Local State') | ConvertFrom-Json; foreach($p in $ls.profile.info_cache.PSObject.Properties){ $names[$p.Name]=$p.Value.name } } catch {}; $out=@('# DRVO Chrome profile detection (read-only) ' + (Get-Date -Format s)); $out+='# profile folder | profile name | DRVO folder loaded by Chrome | source file'; $n=0; Get-ChildItem -LiteralPath $ud -Directory | ForEach-Object { $d=$_; $hit=$null; foreach($f in @('Secure Preferences','Preferences')){ $pf=Join-Path $d.FullName $f; if(-not $hit -and (Test-Path -LiteralPath $pf)){ $raw=Get-Content -Raw -LiteralPath $pf; if($raw -and $raw.Contains($q + $id + $q)){ $path='(path not parsed)'; try { $e=($raw | ConvertFrom-Json).extensions.settings.$id; if($e -and $e.path){ $path=$e.path } } catch { $m=[regex]::Match($raw, [regex]::Escape($q + $id + $q) + '.{0,4000}?' + $q + 'path' + $q + ':' + $q + '([^' + $q + ']+)' + $q); if($m.Success){ $path=$m.Groups[1].Value.Replace('\\','\') } }; $hit=('{0} | {1} | {2} | {3}' -f $d.Name,$names[$d.Name],$path,$f) } } }; if($hit){ $out+=$hit; $n++; $st=Join-Path $d.FullName ('Local Extension Settings\' + $id); if(Test-Path -LiteralPath $st){ $sz=(Get-ChildItem -LiteralPath $st -File -Recurse | Measure-Object -Property Length -Sum).Sum; $out+=('#   DRVO local storage folder size for ' + $d.Name + ': ' + $sz + ' bytes (size only; contents not read)') } } }; $out+=('# matches: ' + $n); $out | Set-Content -LiteralPath $env:OUT -Encoding UTF8"
echo Detection written to "%OUT%"
type "%OUT%"
timeout /t 5 >nul
