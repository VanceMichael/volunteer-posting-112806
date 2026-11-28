import { readFile } from 'node:fs/promises'
import { createApp } from './src/app.mjs'

const postings = JSON.parse(await readFile(new URL('./fixtures/postings.json', import.meta.url), 'utf8'))
const port = Number(process.env.PORT ?? 8080)
const partnerBase = process.env.PARTNER_BASE ?? 'http://127.0.0.1:4100'

const { server } = createApp({ postings, partnerBase })
server.listen(port, '127.0.0.1', () => {
  console.log(`调岗与补助服务监听 http://127.0.0.1:${server.address().port}，对接方 ${partnerBase}`)
})
