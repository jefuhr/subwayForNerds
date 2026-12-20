import type { TransitService } from '../server/service';

/**
 * Synthetic express service for simulator acceptance, never live provider data: the
 * recorded feeds have no 6 express trains at fixture time, so the first two 6 trains
 * at 14 St-Union Sq are relabeled 6X to show the express diamond and its filter.
 */
export function installExpressUIFixture(service: TransitService) {
  const board = service.boards.get('602')!;
  let relabeled = 0;
  board.departures = board.departures.map(departure => departure.route === '6' && relabeled++ < 2 ? { ...departure, route: '6X' } : departure);
  if (relabeled < 2) throw new Error('The recorded Union Sq board no longer has two 6 trains to relabel');
}
