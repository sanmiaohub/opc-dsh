import { readFileSync } from 'node:fs'

// Capture once, alongside the loaded Host code. Editing the checkout isn't a hot upgrade.
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
export const pluginVersion = manifest.version
const notes = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8')
const releases = notes.split(/^## /m).slice(1).map(section => {
  const [heading, ...lines] = section.trim().split(/\r?\n/)
  const [version, date] = heading.split(' - ')
  return { version, date, items: lines.filter(line => line.startsWith('- ')).map(line => line.slice(2)) }
})
export const pluginInfo = { name: manifest.name, version: pluginVersion, dshRange: manifest.engines.dsh, releases }
