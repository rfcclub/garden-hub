## ADDED Requirements
### Requirement: Floor lanes
The Floor SHALL show open work and review orders before recorded history.
#### Scenario: Separate orders
- WHEN claimed review, waiting revision, open implementation and finished orders coexist
- THEN display the first three in their respective lanes and collapse finished work.
#### Scenario: Missing orders
- WHEN the orders source is unavailable
- THEN report missing evidence without empty counts.
