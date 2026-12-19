# SubGrid — browser test of the optimizer panel (Lite HTML): phases, population view, protocol,
# explanations, setup mode.   python3 test/optimizer_ui.py   (needs: node build.mjs, playwright)
import asyncio, os, sys
from playwright.async_api import async_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SHOTS = os.path.join(ROOT, 'test', 'shots'); os.makedirs(SHOTS, exist_ok=True)
fails = []
def check(ok, msg):
    print(('ok    ' if ok else 'FAIL  ') + msg)
    if not ok: fails.append(msg)

async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch(); errs = []
        pg = await b.new_page(viewport={'width': 1500, 'height': 950})
        pg.on('console', lambda m: errs.append(f'{m.type}: {m.text}') if m.type in ('error', 'warning') else None)
        pg.on('pageerror', lambda e: errs.append(f'PAGEERROR: {e}'))
        await pg.goto('file://' + os.path.join(ROOT, 'dist', 'SubGrid-Lite.html')); await pg.wait_for_timeout(1200)
        await pg.click('[data-left="live"]')
        note = await pg.inner_text('#g-design-only .note')
        check('Population' in note and 'Startpunkt' in note, 'Erklärtext nennt Startpunkte + Populationen')
        await pg.click('#lv-run')
        phases = set()
        for _ in range(28):
            await pg.wait_for_timeout(500)
            phases.add((await pg.inner_text('#lv-phase')).split(':')[0].split(',')[0])
        print('   phases seen:', sorted(phases))
        check(any(x.startswith('Evolution') for x in phases) and any(x.startswith('Finale') for x in phases), 'Status zeigt Evolution-Runden und Finale')
        h = await pg.evaluate("document.querySelector('#lv-pops').getBoundingClientRect().height")
        check(not await pg.locator('#lv-pops').is_hidden() and h > 40, f'Populations-Ansicht sichtbar ({h:.0f} px hoch)')
        await pg.click('#lv-proto-wrap summary'); await pg.wait_for_timeout(700)
        heads = await pg.locator('.proto-t thead th').all_inner_texts()
        gens = [t for t in await pg.locator('.proto-t tbody tr td:nth-child(4)').all_inner_texts() if t.strip()]
        check(any(h.strip().lower() == 'gen.' for h in heads) and len(gens) >= 3, f'Protokoll mit Generationen ({len(gens)} Zeilen mit Gen.)')
        await pg.click('#lv-results .res.top summary'); await pg.wait_for_timeout(300)
        expl = await pg.inner_text('#lv-results .res.top details')
        check('Evolution:' in expl and 'Generation' in expl, 'Ergebnis erklärt die Evolution')
        await pg.screenshot(path=SHOTS + '/o1_design.png')
        panel = pg.locator('#left-live'); await panel.screenshot(path=SHOTS + '/o1_panel.png')
        await pg.click('#lv-run'); await pg.wait_for_timeout(300)
        # keep the best result, then improve it in setup mode
        await pg.click('#lv-results .res.top [data-apply]'); await pg.wait_for_timeout(300)
        await pg.click('#g-mode [data-v="setup"]'); await pg.wait_for_timeout(200)
        await pg.click('#lv-run'); await pg.wait_for_timeout(5000)
        ph = await pg.inner_text('#lv-phase')
        check('Evolution um dein Setup' in ph or 'fertig' in ph, 'Setup-Modus: ' + ph)
        await pg.locator('#left-live').screenshot(path=SHOTS + '/o2_setup.png')
        await pg.click('#lv-run')
        await pg.set_viewport_size({'width': 390, 'height': 800}); await pg.wait_for_timeout(400)
        check(not await pg.evaluate('document.documentElement.scrollWidth > innerWidth'), 'kein horizontales Scrollen bei 390 px')
        check(not errs, 'keine Konsolenfehler' + ('' if not errs else ': ' + ' | '.join(errs[:3])))
        await b.close()
    sys.exit(1 if fails else 0)

asyncio.run(main())
