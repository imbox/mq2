import type { EventEmitter } from 'node:events'
import type {
  Channel as AmqpChannel,
  ChannelModel,
  ConsumeMessage,
  Message,
  Options,
  Replies
} from 'amqplib'

/**
 * A server to connect to: an AMQP url, or the options amqplib.connect takes
 */
export type ServerUrl = string | Options.Connect

/**
 * Returns the servers to connect to. Called on the first connect, when all
 * servers returned last time have been tried, and after forgetServers()
 */
export type FindServers = () =>
  | ServerUrl
  | ServerUrl[]
  | null
  | undefined
  | Promise<ServerUrl | ServerUrl[] | null | undefined>

/**
 * Socket options passed to amqplib.connect, e.g. `timeout` and
 * `clientProperties`
 */
export type SocketOptions = Record<string, unknown> & {
  timeout?: number
  clientProperties?: Record<string, unknown>
}

/**
 * One AMQP connection that keeps reconnecting until it is closed.
 *
 * Events: `connect` ({ connection, url }), `disconnect` ({ err }),
 * `connectFailed` ({ err, url }), `blocked` ({ reason }), `unblocked` and
 * `close`.
 */
export class Connection extends EventEmitter {
  constructor(
    url: ServerUrl | undefined,
    options?: {
      connectionOptions?: SocketOptions
      findServers?: FindServers
      /** In seconds. Default 10 */
      heartbeat?: number
      /** Time in ms between reconnect attempts. Default heartbeat * 1000 */
      reconnectTime?: number
    }
  )

  /** The current amqplib connection, or null while disconnected */
  readonly connection: ChannelModel | null

  isConnected(): boolean

  /**
   * Start connecting and wait for the first connection. Reconnect attempts
   * continue in the background even if this times out. Rejects at once if the
   * broker refuses the credentials, and when the connection is closed
   */
  connect(options?: { timeout?: number }): Promise<void>

  createChannel(options?: ChannelOptions): Channel

  /** Find servers again on the next connect */
  forgetServers(): void

  /**
   * Close the current connection and connect again, or skip the wait before
   * the next attempt if disconnected
   */
  reconnect(): void

  close(): Promise<void>
}

export interface ChannelOptions {
  /** Use a confirm channel, so publish resolves when the broker confirms */
  confirm?: boolean
  /** Run on every new channel, e.g. to assert the topology */
  setup?: (channel: AmqpChannel) => unknown
  /** Time in ms before reopening a channel whose setup keeps failing */
  reopenDelay?: number
}

/**
 * An AMQP channel that survives reconnects. The setup function and all
 * consumers run again on every new channel, and messages published without a
 * channel are queued until there is one.
 *
 * Events: `connect`, `disconnect` (the channel was lost, or opening one
 * failed), `error` (err) and `close`.
 */
export class Channel extends EventEmitter {
  /** Messages published but not yet confirmed by the broker */
  readonly unconfirmedCount: number

  /** Messages waiting for a channel */
  readonly queueLength: number

  /** The current amqplib channel, or null while there is none */
  readonly channel: AmqpChannel | null

  /**
   * Resolves when sent, or with confirm when the broker has confirmed it.
   * Rejects after options.timeout ms, when the broker nacks it, or when the
   * channel is closed
   */
  publish(
    exchange: string,
    routingKey: string,
    content: Buffer,
    options?: Options.Publish & { timeout?: number }
  ): Promise<boolean>

  sendToQueue(
    queue: string,
    content: Buffer,
    options?: Options.Publish & { timeout?: number }
  ): Promise<boolean>

  /**
   * Consume from the queue on this channel and every channel after it. If the
   * broker refuses the consumer on the open channel, or the one being opened,
   * e.g. because the queue does not exist, this rejects and the consumer is
   * dropped. Without a connection it resolves with a null consumerTag, and
   * the consumer starts when there is a channel
   */
  consume(
    queue: string,
    onMessage: (message: ConsumeMessage) => unknown,
    options?: Options.Consume & { prefetch?: number }
  ): Promise<{ consumerTag: string | null }>

  /** Cancel all consumers; they are not started again on reconnect */
  cancelAll(): Promise<void>

  /** Does nothing if the message was delivered on an earlier channel */
  ack(message: Message, allUpTo?: boolean): void

  /** Does nothing if the message was delivered on an earlier channel */
  nack(message: Message, allUpTo?: boolean, requeue?: boolean): void

  deleteQueue(
    queue: string,
    options?: Options.DeleteQueue
  ): Promise<Replies.DeleteQueue>

  close(): Promise<void>
}
