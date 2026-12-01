---
"@workspace/lib": minor
"@workspace/config": minor
"@workspace/worker": minor
"@workspace/web": minor
"@elmohq/cli": minor
---

Add Local Falcon as a provider, so a prompt can be answered from every point of a square map grid instead of once with a town in the text. A scan is stored whole — every pin's answer, ranking, competitor list and sources — and the answer Elmo keeps is the pin where the brand actually appeared. Providers can now report what they consumed (`ScrapeResult.usage`), which is how one scan bills its grid: `usage_events` records both the units billed and the grid size, so a 25-point scan is not booked as a single run.
