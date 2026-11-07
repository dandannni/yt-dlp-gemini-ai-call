$ErrorActionPreference = "Continue"

$tracks = @(
    # Album 1: Dua Lipa
    @{ file = "dua_lipa_levitating.mp3"; query = "Dua Lipa Levitating official audio" },
    @{ file = "dua_lipa_dont_start_now.mp3"; query = "Dua Lipa Don't Start Now official audio" },
    @{ file = "dua_lipa_physical.mp3"; query = "Dua Lipa Physical official audio" },
    @{ file = "dua_lipa_break_my_heart.mp3"; query = "Dua Lipa Break My Heart official audio" },
    @{ file = "dua_lipa_dance_the_night.mp3"; query = "Dua Lipa Dance The Night official audio" },
    @{ file = "dua_lipa_new_rules.mp3"; query = "Dua Lipa New Rules official audio" },
    @{ file = "dua_lipa_houdini.mp3"; query = "Dua Lipa Houdini official audio" },
    @{ file = "dua_lipa_one_kiss.mp3"; query = "Calvin Harris Dua Lipa One Kiss official audio" },

    # Album 2: Taylor Swift
    @{ file = "taylor_swift_cruel_summer.mp3"; query = "Taylor Swift Cruel Summer official audio" },
    @{ file = "taylor_swift_blank_space.mp3"; query = "Taylor Swift Blank Space official audio" },
    @{ file = "taylor_swift_anti_hero.mp3"; query = "Taylor Swift Anti-Hero official audio" },
    @{ file = "taylor_swift_shake_it_off.mp3"; query = "Taylor Swift Shake It Off official audio" },
    @{ file = "taylor_swift_style.mp3"; query = "Taylor Swift Style official audio" },
    @{ file = "taylor_swift_love_story.mp3"; query = "Taylor Swift Love Story Taylor's Version official audio" },
    @{ file = "taylor_swift_cardigan.mp3"; query = "Taylor Swift Cardigan official audio" },
    @{ file = "taylor_swift_broken_heart.mp3"; query = "Taylor Swift I Can Do It With a Broken Heart official audio" },

    # Album 3: Valhalla Calling & Viking Anthems
    @{ file = "valhalla_calling_miracle.mp3"; query = "Miracle of Sound Valhalla Calling official" },
    @{ file = "valhalla_calling_peyton.mp3"; query = "Peyton Parrish Valhalla Calling official" },
    @{ file = "valhalla_calling_duet.mp3"; query = "Miracle of Sound Peyton Parrish Valhalla Calling Duet" },
    @{ file = "peyton_parrish_dane.mp3"; query = "Peyton Parrish Dane official" },
    @{ file = "the_hu_wolf_totem.mp3"; query = "The Hu Wolf Totem official" },
    @{ file = "gealdyr_valhalla.mp3"; query = "Gealdyr Valhalla official" },

    # Album 4: Alan Walker
    @{ file = "alan_walker_faded.mp3"; query = "Alan Walker Faded official audio" },
    @{ file = "alan_walker_alone.mp3"; query = "Alan Walker Alone official audio" },
    @{ file = "alan_walker_the_spectre.mp3"; query = "Alan Walker The Spectre official audio" },
    @{ file = "alan_walker_on_my_way.mp3"; query = "Alan Walker On My Way official audio" },
    @{ file = "alan_walker_darkside.mp3"; query = "Alan Walker Darkside official audio" },
    @{ file = "alan_walker_sing_me_to_sleep.mp3"; query = "Alan Walker Sing Me to Sleep official audio" },
    @{ file = "alan_walker_all_falls_down.mp3"; query = "Alan Walker All Falls Down official audio" },
    @{ file = "alan_walker_lily.mp3"; query = "Alan Walker Lily official audio" },

    # Album 5: Spotify Global Top Hits
    @{ file = "billie_eilish_birds_of_a_feather.mp3"; query = "Billie Eilish Birds of a Feather official audio" },
    @{ file = "sabrina_carpenter_espresso.mp3"; query = "Sabrina Carpenter Espresso official audio" },
    @{ file = "the_weeknd_blinding_lights.mp3"; query = "The Weeknd Blinding Lights official audio" },
    @{ file = "post_malone_i_had_some_help.mp3"; query = "Post Malone Morgan Wallen I Had Some Help official audio" },
    @{ file = "teddy_swims_lose_control.mp3"; query = "Teddy Swims Lose Control official audio" },
    @{ file = "benson_boone_beautiful_things.mp3"; query = "Benson Boone Beautiful Things official audio" },
    @{ file = "hozier_too_sweet.mp3"; query = "Hozier Too Sweet official audio" },
    @{ file = "dua_lipa_illusion.mp3"; query = "Dua Lipa Illusion official audio" },
    @{ file = "coldplay_viva_la_vida.mp3"; query = "Coldplay Viva La Vida official audio" },
    @{ file = "harry_styles_as_it_was.mp3"; query = "Harry Styles As It Was official audio" }
)

$outDir = "public/tracks"
if (-not (Test-Path $outDir)) {
    New-Item -ItemType Directory -Force -Path $outDir
}

$i = 0
foreach ($t in $tracks) {
    $i++
    $targetPath = Join-Path $outDir $t.file
    if (Test-Path $targetPath) {
        $size = (Get-Item $targetPath).Length
        if ($size -gt 100000) {
            Write-Host "[$i/$($tracks.Count)] Already downloaded: $($t.file) ($([math]::Round($size/1KB)) KB)"
            continue
        }
    }

    Write-Host "[$i/$($tracks.Count)] Downloading '$($t.query)' -> $($t.file)..."
    $baseName = [System.IO.Path]::GetFileNameWithoutExtension($t.file)
    $tmpOut = Join-Path $outDir "$baseName.%(ext)s"

    & yt-dlp --no-check-certificates --no-playlist -x --audio-format mp3 --audio-quality 7 --postprocessor-args "-ac 1 -ar 16000" -o $tmpOut "ytsearch1:$($t.query)"
    
    if (Test-Path $targetPath) {
        $size = (Get-Item $targetPath).Length
        Write-Host "  -> Success: $([math]::Round($size/1KB)) KB"
    } else {
        Write-Warning "  -> Failed for $($t.file)"
    }
}

Write-Host "All downloads finished!"
