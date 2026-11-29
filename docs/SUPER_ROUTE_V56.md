# SUPER ROUTE v0.56

Supersedes all weighted blending rules. No 50/50 or other mixing of Yandex and BRouter distance, time or price.

1. Read pickup A and destination B, including POI and address, from the incoming offer. Exclude driver-to-pickup geometry.
2. Resolve A/B using local catalogs; reject ambiguous coordinates.
3. With authorized screen capture, extract the passenger route polyline. Establish map projection, orientation and scale with sufficient landmarks; reject uncertain transforms.
4. Match the ordered polyline to legal BRouter roads using intermediate waypoints and geometry similarity. Respect direction and restrictions.
5. Calculate distance and duration from one reconstructed route, then apply tariff, extras once and commissions. No source blending.
6. If visual matching is unavailable or unreliable, use ordinary BRouter with explicit diagnostic; never claim a visual match without evidence.
7. Preserve original displayed forecast and compare with accepted Yandex fare only in the order information window. Preserve all previous UI and privacy requirements.

User requested suspension of checks for this change. This document is a specification, not evidence of implementation or successful compilation. Keep v0.55 unchanged.
