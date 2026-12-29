## WMS inventory writes use the authenticated audit actor

Inventory receive, adjust, move, ASN line receive, putaway completion, and the scan receive and putaway endpoints still require a UUID in `performedBy`. The server records the authenticated staff user ID or API key ID for new movements. Integrations that supplied another operator's ID should expect movements to be attributed to their authenticated identity.
