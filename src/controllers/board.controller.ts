import type { Request, Response } from "express";
import * as board from "../services/board.service.js";
import { addConnectionBody, addNodeBody, caseParams, connectionParams, moveNodeBody, nodeParams } from "../validators/board.validator.js";

// res.locals.user is set by requireAuth; progress_id always comes from it and the case in the URL

export async function getBoard(req: Request, res: Response) {
  const { caseId } = caseParams.parse(req.params);
  res.json(await board.getBoard(res.locals.user.id, caseId));
}

export async function addNode(req: Request, res: Response) {
  const { caseId } = caseParams.parse(req.params);
  const r = await board.addNode(res.locals.user.id, caseId, addNodeBody.parse(req.body));
  res.status(r.created ? 201 : 200).json({ node: r.node });
}

export async function moveNode(req: Request, res: Response) {
  const { caseId, nodeId } = nodeParams.parse(req.params);
  const { x, y } = moveNodeBody.parse(req.body);
  res.json(await board.moveNode(res.locals.user.id, caseId, nodeId, x, y));
}

export async function removeNode(req: Request, res: Response) {
  const { caseId, nodeId } = nodeParams.parse(req.params);
  await board.removeNode(res.locals.user.id, caseId, nodeId);
  res.status(204).end();
}

export async function addConnection(req: Request, res: Response) {
  const { caseId } = caseParams.parse(req.params);
  const r = await board.addConnection(res.locals.user.id, caseId, addConnectionBody.parse(req.body));
  res.status(r.created ? 201 : 200).json({ connection: r.connection });
}

export async function removeConnection(req: Request, res: Response) {
  const { caseId, connectionId } = connectionParams.parse(req.params);
  await board.removeConnection(res.locals.user.id, caseId, connectionId);
  res.status(204).end();
}
