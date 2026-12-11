% Weekly plan: distribute ready tasks with an estimate over the next days.
% Input (generated): day(D, Cap) with D = 0..6 and Cap minutes; task(T, Est); due(T, DD) with DD
% the deadline as day offset from today (may be negative or > 6).
% @rule core.plan.capacity   per-day capacity is not exceeded
% @rule core.plan.late       missed deadlines are minimized first
rule_meta("core.plan.capacity", "pi-one core: daily capacity").
rule_meta("core.plan.late", "pi-one core: minimize missed deadlines").

{ at(T, D) : day(D, _) } 1 :- task(T, _).
scheduled(T) :- at(T, _).
:- day(D, Cap), #sum { E, T : at(T, D), task(T, E) } > Cap.

late(T) :- at(T, D), due(T, DD), D > DD.
late(T) :- task(T, _), due(T, DD), DD <= 6, not scheduled(T).

#minimize { 1@3, T : late(T) }.
#maximize { E@2, T : scheduled(T), task(T, E) }.
#minimize { D@1, T : at(T, D) }.

#show at/2.
#show late/1.
