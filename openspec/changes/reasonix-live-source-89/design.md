# Design
A host supplies the client, base URL and runtime ID. Independent bounded GETs produce a single observation; endpoint failures and invalid data leave the source incomplete while retaining independent evidence. This change does not connect the source to a host.
