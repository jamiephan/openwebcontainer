import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn } from 'typeorm';

// Column types are spelled out: tsx (esbuild) runs decorators but doesn't emit the
// `design:type` metadata TypeORM would otherwise infer them from.
@Entity()
export class Todo {
  @PrimaryGeneratedColumn()
  id: number;

  @Column('text')
  title: string;

  @Column('boolean', { default: false })
  done: boolean;

  @CreateDateColumn()
  createdAt: Date;
}
