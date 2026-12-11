% Property tests (must never derive property_violation/1).
has_plr(N) :- plr(N, _).
property_violation("unique-plr") :- plr(N, A), plr(N, B), A != B.
property_violation("plr-total") :- node(N, _), prop(N, "pl.s", _), prop(N, "pl.f", _), prop(N, "pl.p", _), not has_plr(N).
property_violation("one-evidence") :- need_task(N, K1, _, "plr.evidence"), need_task(N, K2, _, "plr.evidence"), K1 < K2.
