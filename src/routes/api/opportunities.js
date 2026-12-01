import { Router } from 'express'
import { getCachedOpportunities } from '../pages.js'

const router = Router()

router.get('/opportunities', (req, res) => {
  try {
    // Background-refreshed (src/routes/pages.js): the analysis is several full scans.
    const opportunities = getCachedOpportunities(req.query.protocol)
    if (!opportunities) {
      res.set('Retry-After', '30').set('Cache-Control', 'no-store')
      return res.status(503).json({ error: 'Opportunities are being computed, retry shortly' })
    }
    res.json({ opportunities, total: opportunities.length })
  } catch (err) {
    console.error('GET /api/v1/opportunities error:', err)
    res.status(500).json({ error: 'Internal Server Error' })
  }
})


export default router
