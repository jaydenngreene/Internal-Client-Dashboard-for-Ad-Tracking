import path from 'path'
require('dotenv').config({ path: path.join(__dirname, '..', '.env') })
const { db } = require('./src/db')
;(async () => {
  for (let i = 0; i < 180; i++) {
    const r = (await db.query(`SELECT status, posted_at, error, adset_id FROM ad_variation_requests WHERE id = '51e02ecb-dd49-47af-a982-46b790a67df6'`)).rows[0]
    if (r.posted_at || r.status === 'failed') {
      console.log(r)
      console.log((await db.query(`SELECT name, daily_budget, launch_date::text, status FROM creative_adsets WHERE id = $1`, [r.adset_id])).rows)
      console.log((await db.query(`SELECT concept_id, on_image_headline, on_image_extra, primary_text, ad_headline, ad_description, landing_url, image_url, image_url_916, compliance, compliance_note FROM creative_concepts WHERE adset_id = $1 ORDER BY 1`, [r.adset_id])).rows)
      process.exit(0)
    }
    await new Promise((x) => setTimeout(x, 20000))
  }
  console.log('timed out'); process.exit(1)
})()
