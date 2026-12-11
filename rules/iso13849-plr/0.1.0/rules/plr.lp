% @rule plr.graph   PLr from the risk graph. Source: ISO 13849-1:2023, Annex A.
rule_meta("plr.graph", "ISO 13849-1:2023, Annex A (risk graph)").
plr(N, a) :- prop(N, "pl.s", "s1"), prop(N, "pl.f", "f1"), prop(N, "pl.p", "p1").
plr(N, b) :- prop(N, "pl.s", "s1"), prop(N, "pl.f", "f1"), prop(N, "pl.p", "p2").
plr(N, b) :- prop(N, "pl.s", "s1"), prop(N, "pl.f", "f2"), prop(N, "pl.p", "p1").
plr(N, c) :- prop(N, "pl.s", "s1"), prop(N, "pl.f", "f2"), prop(N, "pl.p", "p2").
plr(N, c) :- prop(N, "pl.s", "s2"), prop(N, "pl.f", "f1"), prop(N, "pl.p", "p1").
plr(N, d) :- prop(N, "pl.s", "s2"), prop(N, "pl.f", "f1"), prop(N, "pl.p", "p2").
plr(N, d) :- prop(N, "pl.s", "s2"), prop(N, "pl.f", "f2"), prop(N, "pl.p", "p1").
plr(N, e) :- prop(N, "pl.s", "s2"), prop(N, "pl.f", "f2"), prop(N, "pl.p", "p2").

% @rule plr.risk-doc   The risk parameters must be documented. Source: ISO 13849-1:2023, Annex A.
rule_meta("plr.risk-doc", "ISO 13849-1:2023, Annex A").
need_task(N, "plr-risk-assessment", "Document the risk parameters S, F and P of the safety function", "plr.risk-doc") :- node(N, _).

% @rule plr.evidence   The achieved PL must be verified against PLr. Source: ISO 13849-1:2023 (verification of the achieved PL).
rule_meta("plr.evidence", "ISO 13849-1:2023, verification of the achieved PL against PLr").
need_task(N, "plr-evidence-a", "Verify that the safety function achieves at least PL a", "plr.evidence") :- plr(N, a).
need_task(N, "plr-evidence-b", "Verify that the safety function achieves at least PL b", "plr.evidence") :- plr(N, b).
need_task(N, "plr-evidence-c", "Verify that the safety function achieves at least PL c", "plr.evidence") :- plr(N, c).
need_task(N, "plr-evidence-d", "Verify that the safety function achieves at least PL d", "plr.evidence") :- plr(N, d).
need_task(N, "plr-evidence-e", "Verify that the safety function achieves at least PL e", "plr.evidence") :- plr(N, e).
