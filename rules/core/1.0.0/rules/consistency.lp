% @rule core.decision-conflict
% Two valid (not superseded) decisions on the same key with different values contradict each other.
rule_meta("core.decision-conflict", "pi-one core: decisions must be unique per key").
conflict(N, K, "two valid decisions with different values", "core.decision-conflict") :-
    decision(N, K, V1, _), decision(N, K, V2, _), V1 < V2.

% @rule core.invalid-value
% A property value outside its declared domain.
rule_meta("core.invalid-value", "pi-one core: property values must be in the declared domain").
conflict(N, K, "value outside the declared domain", "core.invalid-value") :- invalid_value(N, K, _).

% @rule core.undeclared-domain
% An unknown property without a declared domain cannot be reasoned about.
rule_meta("core.undeclared-domain", "pi-one core: unknown properties need a declared domain").
conflict(N, K, "unknown property without a declared domain", "core.undeclared-domain") :- undeclared(N, K).
