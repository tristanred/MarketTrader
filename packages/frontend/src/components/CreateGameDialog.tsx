import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useCreateGame } from '@/api/games';
import { toast } from '@/components/ui/toast';
import { toastApiError } from '@/lib/toastApiError';

const schema = z
  .object({
    name: z.string().min(1, 'Required').max(100),
    startDate: z.string().min(1, 'Required'),
    endDate: z.string().min(1, 'Required'),
    // Explicit input generic: zod v4 types z.coerce.* input as `unknown`, which
    // would make FormValues (z.input) unusable as react-hook-form field values.
    startingBalance: z.coerce.number<number>().positive('Must be > 0'),
    allowShortSelling: z.boolean(),
    /**
     * Single bundled toggle: when on, the frontend sends all four backend
     * flags (allowLimitOrders, allowStopOrders, allowBracketOrders, allowGTC)
     * as true. GTC has no meaning without resting order types, so bundling
     * them is the correct UX. Backend retains granular columns for future
     * per-flag control.
     */
    advancedOrders: z.boolean(),
    /** Inverted for the UI: the checkbox reads "Private game", the API takes a visibility enum. */
    isPrivate: z.boolean(),
  })
  .refine((d) => new Date(d.endDate) > new Date(d.startDate), {
    message: 'End must be after start',
    path: ['endDate'],
  })
  // The server refuses a game that would already be over (`endDate must be in
  // the future`); catching it here answers in the form's own words.
  .refine((d) => new Date(d.endDate).getTime() > Date.now(), {
    message: 'End must be in the future',
    path: ['endDate'],
  });

type FormValues = z.input<typeof schema>;
type FormOutput = z.output<typeof schema>;

function toIsoOrEmpty(local: string): string {
  if (!local) return '';
  const d = new Date(local);
  return Number.isNaN(d.getTime()) ? local : d.toISOString();
}

interface CreateGameDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/**
 * Controlled game-creation form. The caller owns `open` because the action
 * that opens it lives in {@link GamesListMenu} — a trigger nested in the menu
 * would be unmounted by the menu's own close while the dialog took focus.
 */
export function CreateGameDialog({ open, onOpenChange }: CreateGameDialogProps) {
  const createGame = useCreateGame();

  const defaults: FormValues = {
    name: '',
    startDate: '',
    endDate: '',
    startingBalance: 100000,
    allowShortSelling: false,
    advancedOrders: false,
    isPrivate: false,
  };

  const form = useForm<FormValues, unknown, FormOutput>({
    resolver: zodResolver(schema),
    defaultValues: defaults,
  });

  const onSubmit = form.handleSubmit(async (values) => {
    try {
      await createGame.mutateAsync({
        name: values.name,
        startDate: toIsoOrEmpty(values.startDate),
        endDate: toIsoOrEmpty(values.endDate),
        startingBalance: values.startingBalance,
        allowShortSelling: values.allowShortSelling,
        allowLimitOrders: values.advancedOrders,
        allowStopOrders: values.advancedOrders,
        allowBracketOrders: values.advancedOrders,
        allowGTC: values.advancedOrders,
        visibility: values.isPrivate ? 'private' : 'public',
      });
      toast({ title: 'Game created', variant: 'success' });
      onOpenChange(false);
      form.reset(defaults);
    } catch (err) {
      toastApiError(err, 'Failed to create game');
    }
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>New game</DialogTitle>
          <DialogDescription>
            Set up a virtual trading tournament. Players start with the same balance.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={onSubmit} className="space-y-4">
          <div className="space-y-1">
            <Label htmlFor="game-name">Name</Label>
            <Input
              id="game-name"
              autoComplete="off"
              data-1p-ignore
              data-lpignore="true"
              data-bwignore
              {...form.register('name')}
            />
            {form.formState.errors.name && (
              <p className="text-xs text-destructive">{form.formState.errors.name.message}</p>
            )}
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label htmlFor="startDate">Start</Label>
              <Input id="startDate" type="datetime-local" {...form.register('startDate')} />
              {form.formState.errors.startDate && (
                <p className="text-xs text-destructive">{form.formState.errors.startDate.message}</p>
              )}
            </div>
            <div className="space-y-1">
              <Label htmlFor="endDate">End</Label>
              <Input id="endDate" type="datetime-local" {...form.register('endDate')} />
              {form.formState.errors.endDate && (
                <p className="text-xs text-destructive">{form.formState.errors.endDate.message}</p>
              )}
            </div>
          </div>
          <div className="space-y-1">
            <Label htmlFor="startingBalance">Starting balance ($)</Label>
            <Input
              id="startingBalance"
              type="number"
              step="any"
              min="0.01"
              {...form.register('startingBalance')}
            />
            {form.formState.errors.startingBalance && (
              <p className="text-xs text-destructive">
                {form.formState.errors.startingBalance.message}
              </p>
            )}
          </div>
          <div className="flex items-start gap-2">
            <input
              id="allowShortSelling"
              type="checkbox"
              className="mt-1 h-4 w-4"
              {...form.register('allowShortSelling')}
            />
            <div className="space-y-0.5">
              <Label htmlFor="allowShortSelling" className="cursor-pointer">
                Allow short selling
              </Label>
              <p className="text-xs text-muted-foreground">
                When enabled, players can SELL SHORT and BUY TO COVER. Leave off for a long-only game.
              </p>
            </div>
          </div>
          <div className="flex items-start gap-2">
            <input
              id="advancedOrders"
              type="checkbox"
              className="mt-1 h-4 w-4"
              {...form.register('advancedOrders')}
            />
            <div className="space-y-0.5">
              <Label htmlFor="advancedOrders" className="cursor-pointer">
                Advanced order types
              </Label>
              <p className="text-xs text-muted-foreground">
                Enables limit, stop, stop-limit, and bracket orders with Good-Til-Cancelled. Leave off for a market-only game.
              </p>
            </div>
          </div>
          <div className="flex items-start gap-2">
            <input
              id="isPrivate"
              type="checkbox"
              className="mt-1 h-4 w-4"
              {...form.register('isPrivate')}
            />
            <div className="space-y-0.5">
              <Label htmlFor="isPrivate" className="cursor-pointer">
                Private game
              </Label>
              <p className="text-xs text-muted-foreground">
                Keeps this game out of the open games list. Anyone with the invite link can still
                join.
              </p>
            </div>
          </div>
          <DialogFooter>
            <Button type="submit" disabled={createGame.isPending}>
              {createGame.isPending ? 'Creating…' : 'Create'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
