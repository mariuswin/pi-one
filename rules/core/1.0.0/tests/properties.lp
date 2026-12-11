% Property tests: derive property_violation/1 when an invariant is broken. Must stay empty.
property_violation("conflict-needs-rule") :- conflict(_, _, _, R), not rule_meta(R, _).
