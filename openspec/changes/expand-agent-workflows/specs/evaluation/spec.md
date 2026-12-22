## ADDED Requirements

### Requirement: Comparative evaluation
Live and fixture reports SHALL separate retrieval strategies and distinguish false refusals, unsupported answers and provider errors.

#### Scenario: Missing billing data
- **WHEN** any provider request in a strategy omits usage or pricing
- **THEN** show unknown for affected totals without inventing zero cost or hiding failed requests
